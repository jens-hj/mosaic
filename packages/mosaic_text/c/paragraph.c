#include "text_internal.h"
#include <fribidi/fribidi.h>
#include <graphemebreak.h>
#include <linebreak.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

typedef struct SpanStyle {
    MosaicTextSpan span;
    Face *primary;
    uint32_t px;
    float ascent, descent, step;
} SpanStyle;

typedef struct Glyph {
    uint32_t id;
    float x, y, advance;
} Glyph;

// Scalar indices stay logical throughout. Only the line's order map is visual.
// Graphemes are indivisible before shaping, HarfBuzz clusters afterwards.
typedef struct Cluster {
    uint32_t byte, grapheme, next, span, run_start, run_end;
    hb_script_t script;
    Face *face;
    uint32_t first, count;
    float advance;
    int unsafe;
} Cluster;

typedef struct LineRange {
    uint32_t byte, glyph, fragment;
    float width;
} LineRange;

typedef struct Paragraph {
    LineRange *ranges;
    MosaicTextCtx *ctx;
    MosaicParagraphOpts opts;
    MosaicParagraphMetrics metrics;
    SpanStyle *styles;
    uint32_t length;
    FriBidiChar *chars;
    FriBidiCharType *types;
    FriBidiBracketType *brackets;
    FriBidiLevel *levels;
    FriBidiStrIndex *order;
    FriBidiParType base;
    char *breaks, *graphemes;
    Cluster *clusters;
    Glyph *glyphs;
    uint32_t used, capacity;
    MosaicShapedGlyph *out;
    MosaicTextCell *cells;
    MosaicLineFragment *fragments;
    uint32_t glyph_cap, fragment_cap;
} Paragraph;

static int init_style(Paragraph *p, SpanStyle *s, MosaicTextSpan span) {
    if (!span.font_id || span.font_id > p->ctx->count) return 0;
    s->primary = p->ctx->faces[span.font_id - 1];
    if (!(span.size > 0)) span.size = 14;
    if (!(span.line_height > 0)) span.line_height = 1.3f;
    s->span = span;
    float requested = span.size * p->opts.scale;
    if (!isfinite(requested) || !isfinite(span.line_height) || !isfinite(span.spacing) ||
        !isfinite(span.pad_x) || !isfinite(span.pad_y)) return 0;
    s->px = (uint32_t)fmaxf(1, roundf(fminf(requested, 256) * 64));
    if (!mosaic_text_set_size(s->primary, s->px)) return 0;
    float effective = s->primary->px / 64.f;
    float unit = span.size / effective;
    FT_Face ft = s->primary->ft;
    float ascent, descent;
#ifdef MOSAIC_IOS_FONTS
    if (s->primary->sized) {
        ascent = CTFontGetAscent(s->primary->sized);
        descent = CTFontGetDescent(s->primary->sized);
    } else
#endif
    {
        ascent = ft->units_per_EM ? effective * ft->ascender / ft->units_per_EM
                                    : ft->size->metrics.ascender / 64.f;
        descent = ft->units_per_EM ? -effective * ft->descender / ft->units_per_EM
                                     : -ft->size->metrics.descender / 64.f;
    }
    // Snap the requested line box only once. The raster cap must never change it.
    s->step = fmaxf(span.size, roundf(requested * span.line_height) / p->opts.scale);
    s->ascent = (s->step + (ascent - descent) * unit) * .5f;
    s->descent = descent * unit;
    return 1;
}

static int decode(Paragraph *p, const char *text, uint32_t len, uint32_t n) {
    hb_buffer_t *b = p->ctx->buffer;
    hb_buffer_reset(b);
    hb_buffer_add_utf8(b, text, len, 0, len);
    if (!hb_buffer_allocation_successful(b)) return 0;
    hb_glyph_info_t *info = hb_buffer_get_glyph_infos(b, &p->length);
    // One sentinel for the terminal caret and one spare slot for the ellipsis.
    size_t size = (size_t)p->length + 2;
#define ALLOC(field) if (!(p->field = calloc(size, sizeof(*p->field)))) return 0
    ALLOC(chars);
    ALLOC(types);
    ALLOC(brackets);
    ALLOC(levels);
    ALLOC(order);
    ALLOC(breaks);
    ALLOC(graphemes);
    ALLOC(clusters);
#undef ALLOC
    uint32_t span = 0;
    for (uint32_t i = 0; i < p->length; ++i) {
        while (span + 1 < n && info[i].cluster >= p->styles[span].span.end) ++span;
        p->chars[i] = info[i].codepoint;
        p->clusters[i].byte = info[i].cluster;
        p->clusters[i].span = span;
    }
    p->clusters[p->length].byte = len;
    p->clusters[p->length].span = span;
    if (p->length) {
        set_linebreaks_utf32(p->chars, p->length, NULL, p->breaks);
        set_graphemebreaks_utf32(p->chars, p->length, NULL, p->graphemes);
        fribidi_get_bidi_types(p->chars, p->length, p->types);
        fribidi_get_bracket_types(p->chars, p->length, p->types, p->brackets);
    }
    return 1;
}

static int reserve_glyphs(Paragraph *p, uint32_t count) {
    if (count > UINT32_MAX - p->used) return 0;
    if (p->used + count <= p->capacity) return 1;
    uint32_t cap = p->used + count;
    if (cap < UINT32_MAX / 2) cap *= 2;
    Glyph *grown = realloc(p->glyphs, (size_t)cap * sizeof(*grown));
    if (!grown) return 0;
    p->glyphs = grown;
    p->capacity = cap;
    return 1;
}

// Give HarfBuzz context on both sides of style, script and fallback boundaries.
// At an unsafe wrap the context stops at the new line edges instead.
static int shape_run(Paragraph *p, uint32_t start, uint32_t end, uint32_t lo, uint32_t hi) {
    Cluster *c = p->clusters;
    Face *face = c[start].face;
    SpanStyle *s = &p->styles[c[start].span];
    if (!mosaic_text_set_size(face, s->px)) return 0;
    hb_buffer_t *b = p->ctx->buffer;
    hb_buffer_reset(b);
    hb_buffer_set_direction(b, p->levels[start] & 1 ? HB_DIRECTION_RTL : HB_DIRECTION_LTR);
    hb_buffer_set_script(b, c[start].script);
    hb_buffer_set_language(b, hb_language_get_default());
    hb_buffer_set_flags(b, (start == lo ? HB_BUFFER_FLAG_BOT : 0) | (end == hi ? HB_BUFFER_FLAG_EOT : 0));
    hb_buffer_add_utf32(b, p->chars + lo, hi - lo, start - lo, end - start);
    if (!hb_buffer_allocation_successful(b)) return 0;
    hb_glyph_info_t *info = hb_buffer_get_glyph_infos(b, NULL);
    for (uint32_t i = start; i < end; ++i) {
        info[i - start].cluster = c[i].grapheme;
        c[i].count = c[i].next = c[i].unsafe = 0;
        c[i].advance = 0;
    }
    hb_shape(face->hb, b, NULL, 0);
    uint32_t count;
    info = hb_buffer_get_glyph_infos(b, &count);
    hb_glyph_position_t *pos = hb_buffer_get_glyph_positions(b, NULL);
    if (!hb_buffer_allocation_successful(b) || !reserve_glyphs(p, count)) return 0;
    float factor = s->span.size / face->px;
    for (uint32_t i = 0; i < count; ++i) {
        Cluster *cl = &c[info[i].cluster];
        if (!cl->count++) cl->first = p->used;
        cl->unsafe |= hb_glyph_info_get_glyph_flags(info + i) & HB_GLYPH_FLAG_UNSAFE_TO_BREAK;
        Glyph g = {info[i].codepoint, pos[i].x_offset * factor, pos[i].y_offset * factor,
                   pos[i].x_advance * factor};
        p->glyphs[p->used++] = g;
        cl->advance += g.advance;
    }
    uint32_t next = end;
    for (uint32_t i = end; i-- > start;) {
        if (c[i].count || i == start) {
            c[i].next = next;
            next = i;
        }
    }
    return 1;
}

static int itemize(Paragraph *p, uint32_t lo, uint32_t hi) {
    p->base = FRIBIDI_PAR_ON;
    if (lo == hi) return 1;
    if (!fribidi_get_par_embedding_levels_ex(p->types + lo, p->brackets + lo, hi - lo,
                                              &p->base, p->levels + lo)) return 0;
    Cluster *c = p->clusters;
    hb_script_t script = HB_SCRIPT_UNKNOWN;
    for (uint32_t i = lo; i < hi;) {
        uint32_t end = i + 1;
        while (end < hi && p->graphemes[end - 1] == GRAPHEMEBREAK_NOBREAK) ++end;
        for (uint32_t j = i; j < end; ++j) c[j].grapheme = i;
        hb_script_t sc = hb_unicode_script(hb_unicode_funcs_get_default(), p->chars[i]);
        if (sc != HB_SCRIPT_COMMON && sc != HB_SCRIPT_INHERITED && sc != HB_SCRIPT_UNKNOWN) script = sc;
        c[i].script = script;
        c[i].face = mosaic_text_cluster_face(p->ctx, p->styles[c[i].span].primary, p->chars + i, end - i);
        c[i].next = end;
        i = end;
    }
    for (uint32_t i = hi; i-- > lo;) {
        if (c[i].script == HB_SCRIPT_UNKNOWN) c[i].script = script;
        else if (c[i].next) script = c[i].script;
    }
    for (uint32_t i = lo; i < hi;) {
        uint32_t end = c[i].next;
        while (end < hi && p->levels[end] == p->levels[i] && c[end].script == c[i].script &&
               c[end].span == c[i].span && c[end].face == c[i].face) end = c[end].next;
        for (uint32_t j = i; j < end; ++j) {
            c[j].run_start = i;
            c[j].run_end = end;
        }
        if (!shape_run(p, i, end, lo, hi)) return 0;
        i = end;
    }
    return 1;
}

typedef struct Line {
    uint32_t start, end, after;
    int ellipsis;
    float width, above, below;
} Line;

static float append_width(Paragraph *p, uint32_t start, uint32_t i) {
    Cluster *c = p->clusters;
    MosaicTextSpan *s = &p->styles[c[i].span].span;
    int new_span = i == start || c[i].span != c[c[i - 1].grapheme].span;
    return c[i].advance + (new_span ? 2 * s->pad_x : s->spacing);
}

// Prefer a legal word break. With no such opportunity, keep the longest
// fitting prefix of whole clusters, always making at least one cluster progress.
static Line fit_line(Paragraph *p, uint32_t start, uint32_t hi) {
    Cluster *c = p->clusters;
    float limit = p->opts.max_width, width = 0;
    uint32_t legal = start, end = start;
    while (end < hi) {
        MosaicTextSpan *s = &p->styles[c[end].span].span;
        if (end > start && c[end].span != c[end - 1].span && s->pad_x > 0) {
            float chip = 0;
            for (uint32_t j = end; j < hi && c[j].span == c[end].span; j = c[j].next) {
                chip += append_width(p, end, j);
                if (chip > limit) break;
            }
            if (limit > 0 && chip <= limit && width + chip > limit) break;
        }
        float next = width + append_width(p, start, end);
        if (limit > 0 && next > limit && end != start) {
            if (p->chars[end] != ' ' && legal != start) end = legal;
            break;
        }
        width = next;
        end = c[end].next;
        if (p->breaks[end - 1] <= LINEBREAK_ALLOWBREAK ||
            (end < hi && c[end].span != c[end - 1].span && s->pad_x > 0)) legal = end;
    }
    uint32_t after = end;
    if (end < hi) {
        while (after < hi && p->chars[after] == ' ') after = c[after].next;
        while (end > start && p->chars[end - 1] == ' ' && c[end - 1].next == end) --end;
    }
    return (Line){.start = start, .end = end, .after = after};
}

static int shape_ellipsis(Paragraph *p, uint32_t span) {
    uint32_t i = p->length + 1;
    p->chars[i] = 0x2026;
    p->levels[i] = FRIBIDI_IS_RTL(p->base);
    p->clusters[i] = (Cluster){.grapheme = i, .span = span, .script = HB_SCRIPT_COMMON,
        .face = mosaic_text_cluster_face(p->ctx, p->styles[span].primary, p->chars + i, 1)};
    return shape_run(p, i, i + 1, i, i + 1);
}

// Reshape just the part of a cut run on this line. Its right half is handled
// when the next line is known, avoiding repeated shaping of a long suffix.
static int finalize_line(Paragraph *p, Line *line, uint32_t hi) {
    Cluster *c = p->clusters;
    uint32_t start = line->start, end = line->end;
    float limit = p->opts.max_width;
    if (line->ellipsis) {
        if (!shape_ellipsis(p, c[start].span)) return 0;
        float dots = c[p->length + 1].advance;
        if (limit > 0 && dots > limit) {
            line->ellipsis = 0;
            end = start;
        } else if (limit > 0) {
            float width = dots;
            uint32_t i = start;
            while (i < end) {
                width += append_width(p, start, i);
                if (width + p->styles[c[i].span].span.spacing > limit) break;
                i = c[i].next;
            }
            end = i;
        }
    }
    while (start < end) {
        uint32_t left = c[start].run_end < end ? c[start].run_end : end;
        uint32_t right = c[end - 1].run_start > start ? c[end - 1].run_start : start;
        int cut_left = c[start].unsafe, cut_right = end < hi && c[end].unsafe;
        if (cut_left && !shape_run(p, start, left, start, end)) return 0;
        if (cut_right && (!cut_left || right != start) && !shape_run(p, right, end, start, end)) return 0;
        if ((!cut_left && !cut_right) || !(limit > 0)) break;
        float width = line->ellipsis ? c[p->length + 1].advance + p->styles[c[start].span].span.spacing : 0;
        uint32_t i = start;
        while (i < end) {
            width += append_width(p, start, i);
            if (width > limit && (i > start || line->ellipsis)) break;
            i = c[i].next;
        }
        if (i == end) break;
        end = i;
        if (!line->ellipsis) line->after = end;
    }
    line->end = end;
    return 1;
}

static float baseline(Paragraph *p, SpanStyle *s) {
    return roundf(s->ascent * p->opts.scale) / p->opts.scale;
}

static void include_style(Paragraph *p, Line *line, SpanStyle *s) {
    float base = baseline(p, s);
    line->above = fmaxf(line->above, base + s->span.pad_y);
    line->below = fmaxf(line->below, s->step - base + s->span.pad_y);
}

static void emit_glyphs(Paragraph *p, Cluster *cl, float x, float y) {
    SpanStyle *s = &p->styles[cl->span];
    Face *f = cl->face;
    if (!mosaic_text_set_size(f, s->px)) return;
    float unit = s->span.size * 64.f / f->px;
    for (uint32_t j = 0; j < cl->count; ++j) {
        Glyph g = p->glyphs[cl->first + j];
        float raw = (x + g.x) / unit;
        if (!isfinite(raw)) return;
        float whole = floorf(raw);
        uint32_t sub = (uint32_t)roundf((raw - whole) * 4);
        if (sub == 4) { whole += 1; sub = 0; }
        GlyphBounds bounds = mosaic_text_glyph_bounds(f, g.id, sub);
        if (bounds.width && bounds.height) {
            uint32_t index = p->metrics.glyph_count++;
            if (index < p->glyph_cap) {
                uint64_t key = ((uint64_t)f->id << 54) | ((uint64_t)sub << 52) |
                               ((uint64_t)f->px << 32) | g.id;
                p->out[index] = (MosaicShapedGlyph){
                    .key = key, .x = (whole + bounds.left) * unit,
                    .y = y - (roundf(g.y / unit) + bounds.top) * unit,
                    .width = bounds.width * unit, .height = bounds.height * unit,
                    .font_id = f->id, .glyph_id = g.id, .px_size = (sub << 16) | ((f->px + 32) / 64)
                };
            }
        }
        x += g.advance;
    }
}

static void write_cells(Paragraph *p, uint32_t begin, uint32_t end, float x, float trailing, uint32_t flags) {
    if (!p->cells) return;
    for (uint32_t i = begin; i < end; ++i) {
        p->cells[i] = (MosaicTextCell){x, trailing, p->metrics.line_count, flags};
        x = trailing;
        flags &= 2;
    }
}

static int emit_line(Paragraph *p, Line line, uint32_t hi, uint32_t next) {
    Cluster *c = p->clusters;
    uint32_t start = line.start, end = line.end;
    uint32_t row = p->metrics.line_count;
    int rtl = FRIBIDI_IS_RTL(p->base);
    uint32_t count = 0;
    if (start < end) {
        for (uint32_t i = start; i < end; ++i) p->order[i] = i;
        if (!fribidi_reorder_line(0, p->types + start, end - start, 0, p->base,
                                  p->levels + start, NULL, p->order + start)) return 0;
    }
    FriBidiStrIndex *order = p->order + start;
    for (uint32_t j = 0; j < end - start; ++j)
        if (c[order[j]].next) order[count++] = order[j];
    if (line.ellipsis) {
        if (rtl) memmove(order + 1, order, count * sizeof(*order));
        order[rtl ? 0 : count] = p->length + 1;
        ++count;
    }
    if (!count) include_style(p, &line, &p->styles[c[start].span]);
    for (uint32_t j = 0; j < count; ++j) {
        Cluster *cl = &c[order[j]];
        SpanStyle *s = &p->styles[cl->span];
        int first = !j || c[order[j - 1]].span != cl->span;
        if (first) include_style(p, &line, s);
        line.width += cl->advance + (first ? 2 * s->span.pad_x : s->span.spacing);
    }
    if (p->ranges)
        p->ranges[row] = (LineRange){c[start].byte, p->metrics.glyph_count, p->metrics.fragment_count, line.width};
    float spare = fmaxf(0, p->opts.max_width - line.width);
    float x = p->opts.align == 1 ? spare * .5f : p->opts.align == 2 ? spare : 0;
    float y = p->metrics.height + line.above;
    float trailing = x;
    uint32_t direction = rtl ? 2 : 0;
    for (uint32_t j = 0; j < count;) {
        uint32_t span = c[order[j]].span;
        SpanStyle *s = &p->styles[span];
        x += s->span.pad_x;
        MosaicLineFragment frag = {row, span, p->metrics.glyph_count, 0, x,
                                   y - baseline(p, s), 0, s->step, baseline(p, s)};
        do {
            uint32_t i = order[j++];
            Cluster *cl = &c[i];
            int reverse = p->levels[i] & 1;
            if (p->opts.emit_glyphs) emit_glyphs(p, cl, x, y);
            float left = x;
            x += cl->advance;
            if (j < count && c[order[j]].span == span) x += s->span.spacing;
            if (i < p->length) {
                write_cells(p, cl->byte, c[cl->next].byte, reverse ? x : left, reverse ? left : x, reverse ? 3 : 1);
                if (cl->next == end) {
                    trailing = reverse ? left : x;
                    direction = reverse ? 2 : 0;
                }
            }
        } while (j < count && c[order[j]].span == span);
        frag.width = x - frag.x;
        frag.glyph_count = p->metrics.glyph_count - frag.first_glyph;
        if (p->metrics.fragment_count < p->fragment_cap) p->fragments[p->metrics.fragment_count] = frag;
        ++p->metrics.fragment_count;
        x += s->span.pad_x;
    }
    // Soft wrap spaces belong to the preceding line. A hard break has a
    // separate logical caret, including on an otherwise empty line.
    write_cells(p, c[end].byte, c[line.after].byte, trailing, trailing, direction);
    if (line.after == hi && next > hi)
        write_cells(p, c[hi].byte, c[next].byte, trailing, trailing, direction | 4);
    if (line.after == p->length || (p->opts.max_lines && row + 1 == p->opts.max_lines)) {
        uint32_t from = line.after == hi ? next : line.after;
        write_cells(p, c[from].byte, c[p->length].byte + 1, trailing, trailing, direction);
    }
    p->metrics.width = fmaxf(p->metrics.width, line.width);
    p->metrics.height += line.above + line.below;
    ++p->metrics.line_count;
    return 1;
}

static int hard_break(uint32_t cp) {
    return (cp >= 10 && cp <= 13) || cp == 0x85 || cp == 0x2028 || cp == 0x2029;
}

// An unbounded paragraph aligns to its widest line. Shift the output tapes
// once that width is known, without a second shaping or measuring pass.
static void align_unbounded(Paragraph *p) {
    uint32_t byte = p->clusters[p->length].byte + 1;
    uint32_t glyph = p->metrics.glyph_count, fragment = p->metrics.fragment_count;
    for (uint32_t i = p->metrics.line_count; i-- > 0;) {
        LineRange r = p->ranges[i];
        float dx = (p->metrics.width - r.width) * (p->opts.align == 1 ? .5f : 1);
        if (p->cells) {
            for (uint32_t j = r.byte; j < byte; ++j) {
                p->cells[j].start_x += dx;
                p->cells[j].end_x += dx;
            }
        }
        for (uint32_t j = r.glyph; j < glyph && j < p->glyph_cap; ++j) p->out[j].x += dx;
        for (uint32_t j = r.fragment; j < fragment && j < p->fragment_cap; ++j) p->fragments[j].x += dx;
        byte = r.byte;
        glyph = r.glyph;
        fragment = r.fragment;
    }
}

static int layout(Paragraph *p) {
    if (p->opts.align && p->opts.max_width <= 0) {
        size_t rows = 1;
        for (uint32_t i = 0; i < p->length; ++i) rows += hard_break(p->chars[i]);
        if (rows > 1 && !(p->ranges = calloc(rows, sizeof(*p->ranges)))) return 0;
    }
    for (uint32_t lo = 0;;) {
        uint32_t hi = lo;
        while (hi < p->length && !hard_break(p->chars[hi])) ++hi;
        uint32_t next = hi + (hi < p->length);
        if (next < p->length && p->chars[hi] == '\r' && p->chars[next] == '\n') ++next;
        if (!itemize(p, lo, hi)) return 0;
        uint32_t pos = lo;
        do {
            Line line = fit_line(p, pos, hi);
            int last = p->opts.max_lines && p->metrics.line_count + 1 == p->opts.max_lines;
            line.ellipsis = last && p->opts.overflow && (line.after < p->length ||
                (pos < hi && p->opts.max_width > 0 && append_width(p, pos, pos) > p->opts.max_width));
            if (!finalize_line(p, &line, hi) || !emit_line(p, line, hi, next)) return 0;
            if (last) return 1;
            pos = line.after;
        } while (pos < hi);
        if (hi == p->length) return 1;
        lo = next;
    }
}

void mosaic_text_shape_paragraph(
    uint64_t handle, const char *text, uint32_t len,
    const MosaicTextSpan *spans, uint32_t n, const MosaicParagraphOpts *opts,
    MosaicShapedGlyph *glyphs, uint32_t glyph_cap, MosaicTextCell *cells, uint32_t cell_cap,
    MosaicLineFragment *fragments, uint32_t fragment_cap, MosaicParagraphMetrics *out
) {
    if (!out) return;
    *out = (MosaicParagraphMetrics){0};
    if (!handle || (!text && len) || len > INT_MAX || !spans || !n || !opts || spans[n - 1].end != len) return;
    Paragraph p = {.ctx = (void *)(uintptr_t)handle, .opts = *opts,
        .out = glyphs, .glyph_cap = glyphs ? glyph_cap : 0,
        .cells = cell_cap > len ? cells : NULL,
        .fragments = fragments, .fragment_cap = fragments ? fragment_cap : 0};
    if (!(p.opts.scale > 0)) p.opts.scale = 1;
    if (!isfinite(p.opts.max_width)) p.opts.max_width = 0;
    p.styles = calloc(n, sizeof(*p.styles));
    if (!p.styles) return;
    for (uint32_t i = 0; i < n; ++i)
        if ((i && spans[i].end < spans[i-1].end) || !init_style(&p, &p.styles[i], spans[i])) goto done;
    p.metrics.ascent = p.styles[0].ascent;
    p.metrics.descent = p.styles[0].descent;
    p.metrics.line_step = p.styles[0].step;
    if (decode(&p, text ? text : "", len, n) && layout(&p)) {
        if (p.ranges) align_unbounded(&p);
        *out = p.metrics;
    }
done:
    free(p.ranges);
    free(p.styles);
    free(p.chars);
    free(p.types);
    free(p.brackets);
    free(p.levels);
    free(p.order);
    free(p.breaks);
    free(p.graphemes);
    free(p.clusters);
    free(p.glyphs);
}

static void shape_impl(uint64_t handle, uint32_t font_id, const char *text, uint32_t len,
                       float size, float height, float spacing, uint32_t align, uint32_t overflow,
                       uint32_t max_lines, float scale, float width, MosaicShapedGlyph *glyphs,
                       uint32_t cap, MosaicTextMetrics *out, MosaicTextCell *cells) {
    MosaicTextSpan span = {len, font_id, size, height, spacing, 0, 0};
    MosaicParagraphOpts opts = {scale, width, align, overflow, max_lines, !cells};
    mosaic_text_shape_paragraph(handle, text, len, &span, 1, &opts, glyphs, cap, cells,
                                cells ? len + 1 : 0, NULL, 0, out);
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
