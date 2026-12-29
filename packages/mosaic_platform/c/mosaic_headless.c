#include "mosaic_headless.h"
#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#define SCRIPT_BYTES 16384
#define EVENT_BYTES 1024

static bool number(const char *s, uint32_t *out) {
    if (!s || *s < '0' || *s > '9') return false;
    char *end;
    unsigned long long value = strtoull(s, &end, 10);
    if (*end || value > UINT32_MAX) return false;
    *out = (uint32_t)value;
    return true;
}

static bool pair(const char *s, char separator, float *x, float *y) {
    if (!s) return false;
    char *end;
    *x = strtof(s, &end);
    if (end == s || *end != separator) return false;
    s = end + 1;
    *y = strtof(s, &end);
    return end != s && !*end && *x >= -1000000 && *x <= 1000000 && *y >= -1000000 && *y <= 1000000;
}

/* Match SDL's logical viewport rounding. Keep invalid resizes out of the GPU queue. */
static bool resize_target(MosaicHeadless *v, float w, float h) {
    if (!(w > 0 && h > 0)) return false;
    if (w < v->min_w) w = (float)v->min_w;
    if (h < v->min_h) h = (float)v->min_h;
    MosaicWindowMetrics *m = &v->metrics;
    float pw = w * m->scale, ph = h * m->scale;
    if (pw < 0.5f || ph < 0.5f || pw > 8192 || ph > 8192) return false;
    m->physical_width = (uint32_t)(pw + 0.5f);
    m->physical_height = (uint32_t)(ph + 0.5f);
    m->logical_width = m->physical_width / m->scale;
    m->logical_height = m->physical_height / m->scale;
    return true;
}

bool mosaic_headless_open(MosaicHeadless *v, const char *title, int32_t w, int32_t h, bool primary) {
#ifdef SDL_PLATFORM_LINUX
    /* Mesa's implicit Vulkan device selector probes both display servers even
     * for a surfaceless adapter. Disable it before starting any GPU threads. */
    if (primary && SDL_setenv_unsafe("NODEVICE_SELECT", "1", 1) != 0) return false;
#endif
    static uint32_t serial;
    const char *density = getenv("MOSAIC_HEADLESS_SCALE");
    char *end;
    float scale = density ? strtof(density, &end) : 0;
    v->metrics.scale = density && !*end && scale >= 0.125f && scale <= 8 ? scale : 1;
    float x, y;
    if (!(primary && pair(getenv("MOSAIC_HEADLESS_SIZE"), 'x', &x, &y) && resize_target(v, x, y)) &&
        !resize_target(v, (float)w, (float)h)) return false;
    v->title = SDL_strdup(title ? title : "Mosaic");
    if (!v->title) return false;
    if (++serial == 0) ++serial;
    v->id = serial;
    v->focused = true;
    uint32_t limit;
    if (number(getenv("MOSAIC_MAX_FRAMES"), &limit)) v->limit = limit;
    const char *script = primary ? getenv("MOSAIC_HEADLESS_EVENTS") : NULL;
    if (script && SDL_strnlen(script, SCRIPT_BYTES + 1) <= SCRIPT_BYTES)
        v->next = v->script = SDL_strdup(script);
    return true;
}

static SDL_Keycode keycode(const char *s) {
    if (s[0] && !s[1] && (unsigned char)s[0] < 128) return SDL_tolower(s[0]);
    static const struct { const char *name; SDL_Keycode key; } keys[] = {
        {"Escape", SDLK_ESCAPE}, {"Enter", SDLK_RETURN}, {"Tab", SDLK_TAB}, {"Space", SDLK_SPACE},
        {"Backspace", SDLK_BACKSPACE}, {"Delete", SDLK_DELETE}, {"F12", SDLK_F12},
        {"Left", SDLK_LEFT}, {"Right", SDLK_RIGHT}, {"Up", SDLK_UP}, {"Down", SDLK_DOWN},
        {"Home", SDLK_HOME}, {"End", SDLK_END},
    };
    for (size_t i = 0; i < SDL_arraysize(keys); ++i)
        if (!strcmp(s, keys[i].name)) return keys[i].key;
    return SDLK_UNKNOWN;
}

bool mosaic_headless_event(MosaicHeadless *v, const char *s) {
    if (!s || SDL_strnlen(s, EVENT_BYTES + 1) > EVENT_BYTES) return false;
    MosaicEvent e = { .window_id = v->id };
    char *text = NULL;
    if (!strcmp(s, "quit")) {
        e.kind = MOSAIC_EVENT_QUIT;
        e.window_id = 0;
    } else if (!strncmp(s, "text:", 5) && s[5]) {
        const char *value = s + 5;
        text = SDL_strdup(value);
        if (!text) return false;
        e.kind = MOSAIC_EVENT_TEXT_CHAR;
        e.u0 = SDL_StepUTF8(&value, NULL);
    } else if (!strncmp(s, "key:", 4)) {
        e.kind = MOSAIC_EVENT_KEY_DOWN;
        e.u0 = keycode(s + 4);
        if (!e.u0) return false;
        mosaic_headless_enqueue(e, NULL);
        e.kind = MOSAIC_EVENT_KEY_UP;
    } else {
        const char *args = strchr(s, ':');
        if (!args || !pair(args + 1, ',', &e.a, &e.b)) return false;
        if (!strncmp(s, "move:", 5)) e.kind = MOSAIC_EVENT_POINTER_MOVE;
        else if (!strncmp(s, "down:", 5)) e.kind = MOSAIC_EVENT_POINTER_DOWN;
        else if (!strncmp(s, "up:", 3)) e.kind = MOSAIC_EVENT_POINTER_UP;
        else if (!strncmp(s, "scroll:", 7)) e.kind = MOSAIC_EVENT_SCROLL;
        else if (!strncmp(s, "resize:", 7)) {
            if (!resize_target(v, e.a, e.b)) return false;
            e.kind = MOSAIC_EVENT_RESIZED;
            e.a = v->metrics.logical_width;
            e.b = v->metrics.logical_height;
            e.c = v->metrics.scale;
            e.u0 = v->metrics.physical_width;
            e.u1 = v->metrics.physical_height;
        } else return false;
        if (e.kind == MOSAIC_EVENT_POINTER_DOWN || e.kind == MOSAIC_EVENT_POINTER_UP) e.u0 = SDL_BUTTON_LEFT;
    }
    mosaic_headless_enqueue(e, text);
    return true;
}

/* One action per successful app frame. A wait specifies the gap from the
 * previous action (or startup), so polling in a loop cannot consume time. */
bool mosaic_headless_presented(MosaicHeadless *v, uint64_t count) {
    if (v->limit && count >= v->limit) return true;
    while (v->next && count >= v->due) {
        char *s = v->next;
        char *end = strpbrk(s, ";\r\n");
        if (end) *end++ = 0;
        v->next = end;
        uint32_t frames;
        if (!strncmp(s, "wait:", 5) && number(s + 5, &frames)) {
            v->due += frames;
        } else if (mosaic_headless_event(v, s)) {
            v->due = count;
            break;
        }
    }
    return false;
}
