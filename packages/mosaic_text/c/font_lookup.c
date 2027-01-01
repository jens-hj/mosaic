#include "text_internal.h"
#include <string.h>

// Joiners and variation selectors need no standalone glyph in a grapheme.
static int needs_glyph(uint32_t c) {
    return c != 0x200c && c != 0x200d && !(c >= 0xfe00 && c <= 0xfe0f) &&
           !(c >= 0xe0100 && c <= 0xe01ef);
}

int mosaic_text_covers(FT_Face ft, const uint32_t *chars, uint32_t count) {
    for (uint32_t i = 0; i < count; ++i)
        if (needs_glyph(chars[i]) && !FT_Get_Char_Index(ft, chars[i])) return 0;
    return 1;
}

#ifdef MOSAIC_USE_FONTCONFIG

static int covers_charset(const FcCharSet *set, const uint32_t *chars, uint32_t count) {
    for (uint32_t i = 0; i < count; ++i)
        if (needs_glyph(chars[i]) && !FcCharSetHasChar(set, chars[i])) return 0;
    return 1;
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
static Face *pattern_face(MosaicTextCtx *ctx, FcPattern *p, const char *family,
                         uint32_t weight, uint32_t italic) {
    FcChar8 *file;
    int index = 0;
    if (FcPatternGetString(p, FC_FILE, 0, &file) != FcResultMatch) return NULL;
    FcPatternGetInteger(p, FC_INDEX, 0, &index);
    const char *path = (const char *)file;
    return mosaic_text_file_face(ctx, path, index, family, weight, italic);
}

Face *mosaic_text_system_face(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic) {
    Face *f = NULL;
    FcPattern *query = font_query(ctx, family, weight, italic);
    if (query) {
        FcResult result;
        FcPattern *match = FcFontMatch(ctx->fc, query, &result);
        if (match) {
            f = pattern_face(ctx, match, family, weight, italic);
            FcPatternDestroy(match);
        }
        FcPatternDestroy(query);
    }
    return f;
}

Face *mosaic_text_system_fallback(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
    if (!primary->fallbacks) {
        FcPattern *query = font_query(ctx, primary->family, primary->weight, primary->italic);
        if (!query) return NULL;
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
            !covers_charset(charset, chars, count)) continue;
        Face *f = pattern_face(ctx, p, primary->family, primary->weight, primary->italic);
        if (f && mosaic_text_covers(f->ft, chars, count)) return f;
    }
    return NULL;
}

#elif defined(MOSAIC_USE_CORETEXT)

#include <limits.h>
#include <strings.h>

#ifdef MOSAIC_IOS_FONTS
int mosaic_text_native_covers(hb_font_t *font, const uint32_t *chars, uint32_t count) {
    hb_codepoint_t glyph;
    for (uint32_t i = 0; i < count; ++i)
        if (needs_glyph(chars[i]) && !hb_font_get_nominal_glyph(font, chars[i], &glyph)) return 0;
    return 1;
}
#endif

static CTFontRef apple_font(const char *family, uint32_t weight, uint32_t italic) {
    if (!strcasecmp(family, "sans-serif") || !strcasecmp(family, "sans")) family = "Helvetica Neue";
    else if (!strcasecmp(family, "serif")) family = "Times New Roman";
    else if (!strcasecmp(family, "monospace") || !strcasecmp(family, "mono")) family = "Menlo";

    CFStringRef name = CFStringCreateWithCString(NULL, family, kCFStringEncodingUTF8);
    if (!name) return NULL;
    // CoreText has a normalized weight scale with regular at 0 and bold near 0.4.
    static const double weights[] = {-0.8, -0.8, -0.6, -0.4, 0, 0.23, 0.3, 0.4, 0.56, 0.62, 1};
    double value = weights[(weight + 50) / 100];
    int32_t symbolic = (italic ? kCTFontTraitItalic : 0) | (weight >= 700 ? kCTFontTraitBold : 0);
    CFNumberRef w = CFNumberCreate(NULL, kCFNumberDoubleType, &value);
    CFNumberRef style = CFNumberCreate(NULL, kCFNumberSInt32Type, &symbolic);
    const void *trait_keys[] = {kCTFontWeightTrait, kCTFontSymbolicTrait};
    const void *trait_values[] = {w, style};
    CFDictionaryRef traits = w && style ? CFDictionaryCreate(NULL, trait_keys, trait_values, 2,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) : NULL;
    const void *keys[] = {kCTFontFamilyNameAttribute, kCTFontTraitsAttribute};
    const void *values[] = {name, traits};
    CFDictionaryRef attrs = traits ? CFDictionaryCreate(NULL, keys, values, 2,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks) : NULL;
    CTFontDescriptorRef query = attrs ? CTFontDescriptorCreateWithAttributes(attrs) : NULL;
    CTFontDescriptorRef match = query ? CTFontDescriptorCreateMatchingFontDescriptor(query, NULL) : NULL;
    CTFontRef font = match ? CTFontCreateWithFontDescriptor(match, 12, NULL) : NULL;
    if (match) CFRelease(match);
    if (query) CFRelease(query);
    if (attrs) CFRelease(attrs);
    if (traits) CFRelease(traits);
    if (style) CFRelease(style);
    if (w) CFRelease(w);
    CFRelease(name);
    return font;
}

// A URL can name a whole TTC. Find the selected member by its PostScript name
// before inserting it into the face table (which has a finite key space).
static int apple_index(MosaicTextCtx *ctx, const char *path, CTFontRef font) {
    char name[256];
    CFStringRef ps = CTFontCopyPostScriptName(font);
    if (!ps) return 0;
    int named = CFStringGetCString(ps, name, sizeof(name), kCFStringEncodingUTF8);
    CFRelease(ps);
    if (!named) return 0;
    for (uint32_t i = 0; i < ctx->count; ++i) {
        Face *f = ctx->faces[i];
        if (!f->path || strcmp(f->path, path)) continue;
        const char *member = FT_Get_Postscript_Name(f->ft);
        if (member && !strcmp(member, name)) return f->index;
    }
    for (int i = 0, n = 1; i < n; ++i) {
        FT_Face ft;
        if (FT_New_Face(ctx->ft, path, i, &ft)) break;
        n = (int)ft->num_faces;
        const char *member = FT_Get_Postscript_Name(ft);
        int match = member && !strcmp(member, name);
        FT_Done_Face(ft);
        if (match) return i;
    }
    return 0;
}

static Face *apple_face(MosaicTextCtx *ctx, CTFontRef font, const char *family,
                        uint32_t weight, uint32_t italic) {
    CFURLRef url = CTFontCopyAttribute(font, kCTFontURLAttribute);
    if (!url) return NULL;
    char path[PATH_MAX];
    int ok = CFURLGetFileSystemRepresentation(url, true, (UInt8 *)path, sizeof(path));
    CFRelease(url);
    if (!ok) return NULL;
    return mosaic_text_file_face(ctx, path, apple_index(ctx, path, font), family, weight, italic);
}

Face *mosaic_text_system_face(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic) {
    CTFontRef font = apple_font(family, weight, italic);
    if (!font) return NULL;
    Face *f = apple_face(ctx, font, family, weight, italic);
    if (f && !f->cascade_base) f->cascade_base = font;
    else CFRelease(font);
    return f;
}

Face *mosaic_text_system_fallback(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
    CFStringRef text = CFStringCreateWithBytes(NULL, (const UInt8 *)chars, (CFIndex)count * sizeof(*chars),
                                              kCFStringEncodingUTF32LE, false);
    if (!text) return NULL;
    // Memory faces have no CoreText descriptor. Start their cascade at system sans.
    if (!primary->cascade_base)
        primary->cascade_base = apple_font("sans-serif", primary->weight, primary->italic);
    CTFontRef base = primary->cascade_base;
    CTFontRef font = base ? CTFontCreateForString(base, text, CFRangeMake(0, CFStringGetLength(text))) : NULL;
    Face *f = NULL;
#ifdef MOSAIC_IOS_FONTS
    // iOS may expose only the CoreText face, without a readable font file.
    // Its color glyphs also need a native decoder for the sbix strikes.
    if (font && ((CTFontGetSymbolicTraits(font) & kCTFontTraitColorGlyphs) ||
                 (count && chars[0] >= 0x3000 && chars[0] <= 0x9fff)))
        f = mosaic_text_native_fallback(ctx, font, chars, count);
    if (!f && count && chars[0] >= 0x3000 && chars[0] <= 0x9fff) {
        CTFontRef jp = CTFontCreateWithName(CFSTR("HiraginoSans-W6"), 12, NULL);
        if (jp) {
            f = mosaic_text_native_fallback(ctx, jp, chars, count);
            CFRelease(jp);
        }
    }
    if (f) {
        if (font) CFRelease(font);
        CFRelease(text);
        return f;
    }
#endif
    if (font) f = apple_face(ctx, font, primary->family, primary->weight, primary->italic);
    if (font) CFRelease(font);
    CFRelease(text);
    if (f && mosaic_text_covers(f->ft, chars, count)) return f;

    // On macOS 26 CoreText can select a reserved PingFang UI collection
    // that FreeType cannot open. Try a public CJK family through the same
    // face cache and verify coverage of the entire grapheme.
    if (count && chars[0] >= 0x3000 && chars[0] <= 0x9fff) {
        uint32_t id = mosaic_text_resolve_font_ex((uintptr_t)ctx, "Hiragino Sans", primary->weight, primary->italic);
        if (id && mosaic_text_covers(ctx->faces[id - 1]->ft, chars, count)) return ctx->faces[id - 1];
    }
    return NULL;
}

#elif defined(__ANDROID__) || defined(_WIN32)

#include <stdio.h>
#include <stdlib.h>
#ifdef _WIN32
#define same_name(a, b) (_stricmp(a, b) == 0)
#else
#include <strings.h>
#define same_name(a, b) (strcasecmp(a, b) == 0)
#endif

typedef struct FontFiles {
    const char *family;
    const char *files[4]; // Regular, bold, italic, bold italic.
} FontFiles;

// The first three entries also serve the sans, serif and monospace aliases.
// Probe known files directly so this works on Android before API 29 as well.
static const FontFiles families[] = {
#ifdef __ANDROID__
    {"Roboto", {"Roboto-Regular.ttf", "Roboto-Bold.ttf", "Roboto-Italic.ttf", "Roboto-BoldItalic.ttf"}},
    {"Noto Serif", {"NotoSerif-Regular.ttf", "NotoSerif-Bold.ttf", "NotoSerif-Italic.ttf", "NotoSerif-BoldItalic.ttf"}},
    {"Droid Sans Mono", {"DroidSansMono.ttf"}},
    {"Roboto Flex", {"RobotoFlex-Regular.ttf"}},
    {"Noto Sans", {"NotoSans-Regular.ttf", "NotoSans-Bold.ttf", "NotoSans-Italic.ttf", "NotoSans-BoldItalic.ttf"}},
    {"Noto Color Emoji", {"NotoColorEmoji.ttf"}},
    {"Noto Sans CJK", {"NotoSansCJK-Regular.ttc", "NotoSansCJK-Bold.ttc"}},
    {"Noto Sans Arabic", {"NotoSansArabic-Regular.ttf", "NotoSansArabic-Bold.ttf"}},
    {"Noto Naskh Arabic", {"NotoNaskhArabic-Regular.ttf", "NotoNaskhArabic-Bold.ttf"}},
    {"Noto Sans Hebrew", {"NotoSansHebrew-Regular.ttf", "NotoSansHebrew-Bold.ttf"}},
    {"Noto Sans Devanagari", {"NotoSansDevanagari-Regular.ttf", "NotoSansDevanagari-Bold.ttf"}},
    {"Noto Sans Thai", {"NotoSansThai-Regular.ttf", "NotoSansThai-Bold.ttf"}},
    {"Noto Sans Symbols", {"NotoSansSymbols-Regular-Subsetted.ttf"}},
#else
    {"Segoe UI", {"segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf"}},
    {"Georgia", {"georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf"}},
    {"Consolas", {"consola.ttf", "consolab.ttf", "consolai.ttf", "consolaz.ttf"}},
    {"Arial", {"arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"}},
    {"Times New Roman", {"times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"}},
    {"Segoe UI Emoji", {"seguiemj.ttf"}},
    {"Segoe UI Symbol", {"seguisym.ttf"}},
    {"Microsoft YaHei", {"msyh.ttc", "msyhbd.ttc"}},
    {"Yu Gothic", {"YuGothR.ttc", "YuGothB.ttc"}},
    {"Malgun Gothic", {"malgun.ttf", "malgunbd.ttf"}},
#endif
};

// Do not reopen absent OEM files for every grapheme in a fallback run.
#define FAMILY_COUNT (sizeof(families) / sizeof(*families))
_Static_assert(FAMILY_COUNT * 4 <= 64, "missing_files needs four bits per family");

static Face *probe(MosaicTextCtx *ctx, size_t index, uint32_t weight, uint32_t italic) {
    const FontFiles *fonts = &families[index];
    int style = (weight >= 600) + 2 * italic;
    for (;;) {
        const char *file = fonts->files[style];
        uint64_t bit = UINT64_C(1) << (4 * index + style);
        if (file && !(ctx->missing_files & bit)) {
            char path[1024];
#ifdef __ANDROID__
            int n = snprintf(path, sizeof(path), "/system/fonts/%s", file);
#else
            const char *root = getenv("WINDIR");
            if (!root || !*root) root = "C:\\Windows";
            int n = snprintf(path, sizeof(path), "%s\\Fonts\\%s", root, file);
#endif
            if (n > 0 && (size_t)n < sizeof(path)) {
                Face *f = mosaic_text_file_face(ctx, path, 0, fonts->family, weight, italic);
                if (f) return f;
            }
            ctx->missing_files |= bit;
        }
        if (!style) return NULL;
        style = style == 3 ? 1 : 0;
    }
}

Face *mosaic_text_system_face(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic) {
    if (same_name(family, "serif")) return probe(ctx, 1, weight, italic);
    if (same_name(family, "monospace") || same_name(family, "mono"))
        return probe(ctx, 2, weight, italic);
    for (size_t i = 0; i < FAMILY_COUNT; ++i)
        if (same_name(family, families[i].family)) return probe(ctx, i, weight, italic);
    if (!same_name(family, "sans-serif") && !same_name(family, "sans")) return NULL;
    Face *sans = probe(ctx, 0, weight, italic);
#ifdef __ANDROID__
    if (!sans) sans = probe(ctx, 3, weight, italic); // Roboto Flex
    if (!sans) sans = probe(ctx, 4, weight, italic); // Noto Sans
#endif
    return sans;
}

Face *mosaic_text_system_fallback(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
    for (size_t i = 0; i < FAMILY_COUNT; ++i) {
        Face *f = probe(ctx, i, primary->weight, primary->italic);
        if (f && mosaic_text_covers(f->ft, chars, count)) return f;
    }
    return NULL;
}

#else

// Hosts without a native SDK (including Zig's Darwin libc-only checks).
Face *mosaic_text_system_face(MosaicTextCtx *ctx, const char *family, uint32_t weight, uint32_t italic) {
    return NULL;
}

Face *mosaic_text_system_fallback(MosaicTextCtx *ctx, Face *primary, const uint32_t *chars, uint32_t count) {
    return NULL;
}

#endif
