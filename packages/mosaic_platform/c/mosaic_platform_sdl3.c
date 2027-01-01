#include "mosaic_platform.h"
#include "mosaic_headless.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#ifdef SDL_PLATFORM_LINUX
#include <locale.h>
#endif

#ifdef SDL_PLATFORM_WINDOWS
#include <windows.h>
#include <delayimp.h>
#endif

#ifdef __APPLE__
#include <SDL3/SDL_metal.h>
#endif

#ifdef __ANDROID__
#include <dlfcn.h>
#endif

#if defined(__ANDROID__) || (defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE)
#define MOSAIC_MOBILE 1
#else
#define MOSAIC_MOBILE 0
#endif

#define MOSAIC_CURSOR_COUNT (MOSAIC_CURSOR_RESIZE_NESW + 1)
#define MOSAIC_CURSOR_PROPERTY "mosaic.cursor_kind"
#define MOSAIC_MIN_WIDTH_PROPERTY "mosaic.min_width"
#define MOSAIC_MIN_HEIGHT_PROPERTY "mosaic.min_height"
#define MOSAIC_UNITS_PROPERTY "mosaic.units"

typedef struct HitTest {
    int32_t border;
    MosaicDragRect *rects;
    size_t drag_count, total;
} HitTest;

typedef struct MosaicWindowSlot {
    SDL_Window *window;
    HitTest hit;
    MosaicHeadless virtual_window; /* Nonzero id replaces the SDL window. */
#ifdef __APPLE__
    SDL_MetalView metal_view;
#endif
} MosaicWindowSlot;

static int g_sdl_refcount = 0;
static size_t g_virtual_count;
static char *g_clipboard;
static Uint32 g_lifecycle_event;
static uint32_t g_last_transition;

void mosaic_platform_log_message(const char *message) {
    SDL_Log("%s", message);
}

int32_t mosaic_platform_is_mobile(void) {
    return MOSAIC_MOBILE;
}

static uint32_t lifecycle_kind(Uint32 type) {
    switch (type) {
        case SDL_EVENT_WILL_ENTER_BACKGROUND:
        case SDL_EVENT_DID_ENTER_BACKGROUND:
            return MOSAIC_EV_APP_SUSPENDED;
        case SDL_EVENT_WILL_ENTER_FOREGROUND:
        case SDL_EVENT_DID_ENTER_FOREGROUND:
            return MOSAIC_EV_APP_RESUMED;
        case SDL_EVENT_LOW_MEMORY:
            return MOSAIC_EV_LOW_MEMORY;
        default: return 0;
    }
}

/* SDL_SendAppEvent calls watchers directly without queueing the event. Forward
 * it in FIFO order without touching UI state on the notifying thread. Peeping
 * bypasses watchers, so the forwarded event cannot recursively trigger us. */
static bool SDLCALL watch_lifecycle(void *userdata, SDL_Event *event) {
    (void)userdata;
    SDL_Event queued = {0};
    queued.type = g_lifecycle_event;
    queued.user.code = (Sint32)lifecycle_kind(event->type);
    if (!queued.user.code) return true;
    if (SDL_PeepEvents(&queued, 1, SDL_ADDEVENT, 0, 0) != 1)
        SDL_LogError(SDL_LOG_CATEGORY_APPLICATION, "Mosaic lifecycle event lost: %s", SDL_GetError());
    return true;
}

static int headless_requested(void) {
    const char *value = getenv("MOSAIC_HEADLESS");
    return value && (!strcmp(value, "1") || !SDL_strcasecmp(value, "true"));
}

int32_t mosaic_platform_is_headless(void) {
    if (g_virtual_count) return 1;
    if (g_sdl_refcount) return 0;
    return headless_requested();
}

int32_t mosaic_platform_headless_inspect(void) {
    if (!g_virtual_count) return 0;
    const char *value = getenv("MOSAIC_INSPECT");
    return value && (!strcmp(value, "1") || !strcmp(value, "true"));
}

int32_t mosaic_window_headless_event(uint64_t handle, const char *directive) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    return slot && slot->virtual_window.id && mosaic_headless_event(&slot->virtual_window, directive);
}

int32_t mosaic_window_frame_presented(uint64_t handle, uint64_t count) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (!slot || !slot->virtual_window.id) return 0;
    MosaicHeadless *v = &slot->virtual_window;
    if (mosaic_headless_presented(v, count)) return -1;
    return v->limit || v->next;
}

static SDL_Cursor *g_cursors[MOSAIC_CURSOR_COUNT] = {0};
static void purge_window_events(SDL_WindowID id, bool last);

#ifdef SDL_PLATFORM_LINUX
static bool restore_ctype;

/* Xlib consults the process LC_CTYPE for UTF-8 window titles. SDL 3.4.22
 * leaks the XTextProperty on a lossy conversion in the default C locale.
 * Set only character handling at X11 startup, before attaching AccessKit.
 * Preserve any locale the host already configured and leave numbers alone. */
static void init_x11_ctype(void) {
    const char *ctype = setlocale(LC_CTYPE, NULL);
    if (ctype && strcmp(ctype, "C") == 0 && strcmp(SDL_GetCurrentVideoDriver(), "x11") == 0)
        restore_ctype = setlocale(LC_CTYPE, "C.UTF-8") != NULL;
}

/* Preserve the legacy WM_NAME (STRING) used by XFetchName and xdotool.
 * SDL's UTF-8 locale path otherwise uses a UTF-8 atom for both properties.
 * Keep the full Unicode title in _NET_WM_NAME and in the accessibility tree. */
static void set_legacy_x11_title(SDL_Window *window, const char *title) {
    if (!restore_ctype || !title) return;
    SDL_PropertiesID props = SDL_GetWindowProperties(window);
    void *display = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_X11_DISPLAY_POINTER, NULL);
    unsigned long id = (unsigned long)SDL_GetNumberProperty(props, SDL_PROP_WINDOW_X11_WINDOW_NUMBER, 0);
    if (!display || !id) return;
    SDL_SharedObject *x11 = SDL_LoadObject("libX11.so.6");
    if (!x11) return;
    typedef int (*StoreName)(void *, unsigned long, const char *);
    StoreName store_name = (StoreName)SDL_LoadFunction(x11, "XStoreName");
    if (store_name) store_name(display, id, title);
    SDL_UnloadObject(x11);
}
#endif

static void quit_video(void) {
    SDL_RemoveEventWatch(watch_lifecycle, NULL);
    g_lifecycle_event = 0;
    g_last_transition = MOSAIC_EVENT_NONE;
    SDL_Quit();
#ifdef SDL_PLATFORM_LINUX
    if (restore_ctype) {
        const char *ctype = setlocale(LC_CTYPE, NULL);
        if (ctype && strcmp(ctype, "C.UTF-8") == 0) setlocale(LC_CTYPE, "C");
        restore_ctype = false;
    }
#endif
}

static bool hit_enabled(HitTest hit) {
    return hit.border > 0 || hit.drag_count > 0;
}

static uint32_t translate_theme(SDL_SystemTheme t) {
    const char *override = getenv("MOSAIC_THEME");
    if (override) {
        if (strcmp(override, "light") == 0) return MOSAIC_THEME_LIGHT;
        if (strcmp(override, "dark") == 0) return MOSAIC_THEME_DARK;
    }
    switch (t) {
        case SDL_SYSTEM_THEME_LIGHT: return MOSAIC_THEME_LIGHT;
        case SDL_SYSTEM_THEME_DARK: return MOSAIC_THEME_DARK;
        default: return MOSAIC_THEME_UNKNOWN;
    }
}

/* SDL window coordinates per logical pixel. Windows places windows, pointers and hit tests in
 * physical pixels and leaves the display scale to the application. Other systems scale for us. */
static float window_units(SDL_Window *window) {
#ifdef SDL_PLATFORM_WINDOWS
    float scale = SDL_GetWindowDisplayScale(window);
    return scale > 0.0f ? scale : 1.0f;
#else
    (void)window;
    return 1.0f;
#endif
}

/* SDL keeps the minimum in window coordinates, so it has to follow window_units. */
static void apply_min_size(SDL_Window *window) {
    SDL_PropertiesID props = SDL_GetWindowProperties(window);
    float units = window_units(window);
    SDL_SetWindowMinimumSize(window,
        (int)SDL_roundf(SDL_GetNumberProperty(props, MOSAIC_MIN_WIDTH_PROPERTY, 0) * units),
        (int)SDL_roundf(SDL_GetNumberProperty(props, MOSAIC_MIN_HEIGHT_PROPERTY, 0) * units));
}

#ifdef SDL_PLATFORM_WINDOWS
/* SDL keeps the physical size when the scale changes. Keep the logical one, as Windows expects. */
static void follow_display_scale(SDL_Window *window) {
    SDL_PropertiesID props = SDL_GetWindowProperties(window);
    float before = SDL_GetFloatProperty(props, MOSAIC_UNITS_PROPERTY, 1.0f), now = window_units(window);
    int w, h;
    if (before == now || !SDL_GetWindowSize(window, &w, &h)) return;
    SDL_SetFloatProperty(props, MOSAIC_UNITS_PROPERTY, now);
    /* A raised minimum may resize the window, so read the size first. */
    apply_min_size(window);
    if (SDL_GetWindowFlags(window) & (SDL_WINDOW_MAXIMIZED | SDL_WINDOW_FULLSCREEN)) return;
    SDL_SetWindowSize(window, (int)SDL_roundf(w * now / before), (int)SDL_roundf(h * now / before));
}
#endif

/* Physical pixels per logical pixel, for a window of lw coordinates and pw physical pixels. */
static float window_scale(SDL_Window *window, int lw, int pw) {
    float scale = SDL_GetWindowPixelDensity(window);
    if (scale <= 0.0f && lw > 0 && pw > 0) scale = (float)pw / (float)lw;
    if (scale > 0.0f) return scale * window_units(window);
    scale = SDL_GetWindowDisplayScale(window);
    return scale > 0.0f ? scale : 1.0f;
}

static SDL_SystemCursor sdl_cursor_for(uint32_t kind) {
    switch (kind) {
        case MOSAIC_CURSOR_POINTER: return SDL_SYSTEM_CURSOR_POINTER;
        case MOSAIC_CURSOR_TEXT: return SDL_SYSTEM_CURSOR_TEXT;
        case MOSAIC_CURSOR_GRAB: return SDL_SYSTEM_CURSOR_MOVE;
        case MOSAIC_CURSOR_GRABBING: return SDL_SYSTEM_CURSOR_MOVE;
        case MOSAIC_CURSOR_RESIZE_EW: return SDL_SYSTEM_CURSOR_EW_RESIZE;
        case MOSAIC_CURSOR_RESIZE_NS: return SDL_SYSTEM_CURSOR_NS_RESIZE;
        case MOSAIC_CURSOR_RESIZE_NWSE: return SDL_SYSTEM_CURSOR_NWSE_RESIZE;
        case MOSAIC_CURSOR_RESIZE_NESW: return SDL_SYSTEM_CURSOR_NESW_RESIZE;
        case MOSAIC_CURSOR_CROSSHAIR: return SDL_SYSTEM_CURSOR_CROSSHAIR;
        case MOSAIC_CURSOR_NOT_ALLOWED: return SDL_SYSTEM_CURSOR_NOT_ALLOWED;
        default: return SDL_SYSTEM_CURSOR_DEFAULT;
    }
}

static void destroy_cached_cursors(void) {
    for (int i = 0; i < MOSAIC_CURSOR_COUNT; i++) {
        if (g_cursors[i]) {
            SDL_DestroyCursor(g_cursors[i]);
            g_cursors[i] = NULL;
        }
    }
}

uint64_t mosaic_window_create(const char *title, int32_t width, int32_t height, uint32_t flags) {
#ifdef SDL_PLATFORM_WINDOWS
    /* LLD before version 21 loses leading float arguments in the first call of a delay-loaded function. */
    if (FAILED(__HrLoadAllImportsForDll("SDL3.dll"))) return 0;
#endif
    if (mosaic_platform_is_headless()) {
        MosaicWindowSlot *slot = calloc(1, sizeof(*slot));
        if (!slot || !mosaic_headless_open(&slot->virtual_window, title, width, height, !g_virtual_count)) {
            free(slot);
            return 0;
        }
        slot->virtual_window.metrics.theme = translate_theme(SDL_SYSTEM_THEME_UNKNOWN);
        ++g_virtual_count;
        return (uint64_t)(uintptr_t)slot;
    }
    if (g_sdl_refcount == 0) {
        /* Prefer native Wayland over XWayland when WAYLAND_DISPLAY is active so HiDPI / fractional
         * scaling compositors (Niri, Hyprland, Sway, GNOME, KDE) provide native physical buffers
         * instead of bilinearly upscaling a 1x XWayland surface. */
        if (getenv("WAYLAND_DISPLAY") && !getenv("SDL_VIDEO_DRIVER")) {
            SDL_SetHint(SDL_HINT_VIDEO_DRIVER, "wayland,x11");
        }
        SDL_SetHint(SDL_HINT_VIDEO_WAYLAND_SCALE_TO_DISPLAY, "0");
#ifdef __ANDROID__
        /* Let the UI thread process suspension before the next resume. */
        SDL_SetHint(SDL_HINT_ANDROID_BLOCK_ON_PAUSE, "0");
#endif
        if (!SDL_Init(SDL_INIT_VIDEO)) {
            if (MOSAIC_MOBILE) SDL_LogError(SDL_LOG_CATEGORY_VIDEO, "Mosaic video init: %s", SDL_GetError());
            return 0;
        }
        g_lifecycle_event = SDL_RegisterEvents(1);
        if (!g_lifecycle_event || !SDL_AddEventWatch(watch_lifecycle, NULL)) {
            SDL_LogError(SDL_LOG_CATEGORY_APPLICATION, "Mosaic lifecycle init: %s", SDL_GetError());
            quit_video();
            return 0;
        }
#ifdef SDL_PLATFORM_LINUX
        init_x11_ctype();
#endif
        mosaic_platform_a11y_init();
    }

    SDL_WindowFlags sdl_flags = SDL_WINDOW_HIGH_PIXEL_DENSITY;
#if MOSAIC_MOBILE
    (void)flags;
    SDL_Rect bounds = {0};
    if (!SDL_GetDisplayBounds(SDL_GetPrimaryDisplay(), &bounds)) {
        SDL_LogError(SDL_LOG_CATEGORY_VIDEO, "Mosaic display bounds: %s", SDL_GetError());
        if (!g_sdl_refcount) quit_video();
        return 0;
    }
    width = bounds.w;
    height = bounds.h;
    /* Fixed SDL windows lock UIKit and Android to the launch orientation. */
    sdl_flags |= SDL_WINDOW_FULLSCREEN | SDL_WINDOW_RESIZABLE;
#else
    if (flags & MOSAIC_WINDOW_RESIZABLE) {
        sdl_flags |= SDL_WINDOW_RESIZABLE;
    }
    if (flags & MOSAIC_WINDOW_TRANSPARENT) {
        sdl_flags |= SDL_WINDOW_TRANSPARENT;
    }
    if (flags & MOSAIC_WINDOW_BORDERLESS) {
        sdl_flags |= SDL_WINDOW_BORDERLESS;
    }
#endif
#ifdef __APPLE__
    // SDL's dummy driver supports the event queue but has no Metal surface.
    if (strcmp(SDL_GetCurrentVideoDriver(), "dummy") != 0) sdl_flags |= SDL_WINDOW_METAL;
#endif
#ifdef SDL_PLATFORM_WINDOWS
    sdl_flags |= SDL_WINDOW_HIDDEN;
#endif

    SDL_Window *win = SDL_CreateWindow(title ? title : "Mosaic", width, height, sdl_flags);
    if (!win) {
        if (MOSAIC_MOBILE) SDL_LogError(SDL_LOG_CATEGORY_VIDEO, "Mosaic window: %s", SDL_GetError());
        if (g_sdl_refcount == 0) {
            quit_video();
        }
        return 0;
    }

    MosaicWindowSlot *slot = (MosaicWindowSlot *)calloc(1, sizeof(MosaicWindowSlot));
    if (!slot) {
        SDL_DestroyWindow(win);
        if (g_sdl_refcount == 0) {
            quit_video();
        }
        return 0;
    }
    slot->window = win;
#ifdef SDL_PLATFORM_WINDOWS
    float units = window_units(win);
    SDL_SetFloatProperty(SDL_GetWindowProperties(win), MOSAIC_UNITS_PROPERTY, units);
    if (units != 1.0f) SDL_SetWindowSize(win, (int)SDL_roundf(width * units), (int)SDL_roundf(height * units));
#endif
#ifdef SDL_PLATFORM_LINUX
    set_legacy_x11_title(win, title);
#endif
#ifdef __APPLE__
    if (sdl_flags & SDL_WINDOW_METAL) slot->metal_view = SDL_Metal_CreateView(win);
#endif

    g_sdl_refcount++;
    return (uint64_t)(uintptr_t)slot;
}

void mosaic_window_show(uint64_t handle) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) SDL_ShowWindow(slot->window);
}

static bool SDLCALL keep_other_windows(void *window, SDL_Event *event) {
    return SDL_GetWindowFromEvent(event) != window;
}

void mosaic_window_close(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->virtual_window.id) {
        purge_window_events(slot->virtual_window.id, --g_virtual_count == 0);
        if (!g_virtual_count) {
            SDL_free(g_clipboard);
            g_clipboard = NULL;
        }
        SDL_free(slot->virtual_window.title);
        SDL_free(slot->virtual_window.script);
        free(slot->hit.rects);
        free(slot);
        return;
    }
    SDL_WindowID id = SDL_GetWindowID(slot->window);
    if (hit_enabled(slot->hit)) {
        SDL_SetWindowHitTest(slot->window, NULL, NULL);
    }
#ifdef __APPLE__
    if (slot->metal_view) {
        SDL_Metal_DestroyView(slot->metal_view);
        slot->metal_view = NULL;
    }
#endif
    /* Filter while SDL can still resolve the ID. Keep callback data alive
     * until destruction completes. */
    SDL_FilterEvents(keep_other_windows, slot->window);
    SDL_DestroyWindow(slot->window);
    free(slot->hit.rects);
    free(slot);
    g_sdl_refcount--;
    purge_window_events(id, g_sdl_refcount == 0);
    if (g_sdl_refcount == 0) {
        destroy_cached_cursors();
        quit_video();
    }
}

void mosaic_window_destroy(uint64_t handle) {
    mosaic_window_close(handle);
}

uint32_t mosaic_window_id(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    return slot->window ? (uint32_t)SDL_GetWindowID(slot->window) : slot->virtual_window.id;
}

void mosaic_window_focus(uint64_t handle) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        SDL_RaiseWindow(slot->window);
    } else if (slot) {
        slot->virtual_window.focused = true;
        slot->virtual_window.minimized = false;
    }
}

void mosaic_window_position(uint64_t handle, MosaicWindowPosition *out) {
    if (!out) return;
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->virtual_window.id) {
        *out = slot->virtual_window.position;
        return;
    }
    int x = 0, y = 0;
    if (slot && slot->window) {
        SDL_GetWindowPosition(slot->window, &x, &y);
    }
    out->x = x;
    out->y = y;
}

void mosaic_window_set_position(uint64_t handle, int32_t x, int32_t y) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        SDL_SetWindowPosition(slot->window, x, y);
    } else if (slot) {
        slot->virtual_window.position = (MosaicWindowPosition){x, y};
    }
}

void mosaic_window_set_title(uint64_t handle, const char *title) {
    if (handle == 0 || !title) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->virtual_window.id) {
        char *copy = SDL_strdup(title);
        if (copy) {
            SDL_free(slot->virtual_window.title);
            slot->virtual_window.title = copy;
        }
    } else {
        SDL_SetWindowTitle(slot->window, title);
#ifdef SDL_PLATFORM_LINUX
        set_legacy_x11_title(slot->window, title);
#endif
    }
}

void mosaic_window_set_text_input(uint64_t handle, int32_t enabled) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (!slot->window) {
        return;
    }
    if (enabled) {
        SDL_StartTextInput(slot->window);
    } else {
        SDL_StopTextInput(slot->window);
    }
}

void mosaic_window_set_text_input_area(uint64_t handle, int32_t x, int32_t y, int32_t w, int32_t h, int32_t cursor) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (!slot->window) {
        return;
    }
    float units = window_units(slot->window);
    SDL_Rect r = {(int)(x * units), (int)(y * units), (int)((w > 0 ? w : 1) * units), (int)((h > 0 ? h : 1) * units)};
    SDL_SetTextInputArea(slot->window, &r, (int)(cursor * units));
}

/* SDL's active cursor is global. Ignore queued enters for windows that have
 * already lost mouse focus, and restore the new window's last requested shape. */
static void apply_window_cursor(SDL_Window *window) {
    if (!window || window != SDL_GetMouseFocus()) return;
    uint32_t cursor_kind = (uint32_t)SDL_GetNumberProperty(
        SDL_GetWindowProperties(window), MOSAIC_CURSOR_PROPERTY, MOSAIC_CURSOR_DEFAULT);
    if (cursor_kind >= MOSAIC_CURSOR_COUNT) {
        cursor_kind = MOSAIC_CURSOR_DEFAULT;
    }
    if (!g_cursors[cursor_kind]) {
        g_cursors[cursor_kind] = SDL_CreateSystemCursor(sdl_cursor_for(cursor_kind));
    }
    if (g_cursors[cursor_kind]) {
        SDL_SetCursor(g_cursors[cursor_kind]);
    }
}

void mosaic_window_set_cursor(uint64_t handle, uint32_t cursor_kind) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        SDL_SetNumberProperty(SDL_GetWindowProperties(slot->window), MOSAIC_CURSOR_PROPERTY, cursor_kind);
        apply_window_cursor(slot->window);
    } else if (slot) {
        slot->virtual_window.cursor = cursor_kind;
    }
}

static SDL_HitTestResult SDLCALL csd_hit_test(SDL_Window *window, const SDL_Point *point, void *data) {
    const MosaicWindowSlot *slot = data;
    const HitTest *hit = &slot->hit;
    const float units = window_units(window);
    const float x = point->x / units, y = point->y / units;
    const int border = hit->border;
    int width, height;
    if (border > 0 && SDL_GetWindowSize(window, &width, &height)) {
        const bool left = x < border;
        const bool right = x >= width / units - border;
        const bool top = y < border;
        const bool bottom = y >= height / units - border;
        if (top && left) return SDL_HITTEST_RESIZE_TOPLEFT;
        if (top && right) return SDL_HITTEST_RESIZE_TOPRIGHT;
        if (bottom && left) return SDL_HITTEST_RESIZE_BOTTOMLEFT;
        if (bottom && right) return SDL_HITTEST_RESIZE_BOTTOMRIGHT;
        if (top) return SDL_HITTEST_RESIZE_TOP;
        if (bottom) return SDL_HITTEST_RESIZE_BOTTOM;
        if (left) return SDL_HITTEST_RESIZE_LEFT;
        if (right) return SDL_HITTEST_RESIZE_RIGHT;
    }
    /* Walk exclusions first. A resize edge takes precedence over all regions. */
    for (size_t i = hit->total; i > 0; --i) {
        const MosaicDragRect *r = &hit->rects[i - 1];
        if (x >= r->x && x < r->x + r->width && y >= r->y && y < r->y + r->height) {
            return i <= hit->drag_count ? SDL_HITTEST_DRAGGABLE : SDL_HITTEST_NORMAL;
        }
    }
    return SDL_HITTEST_NORMAL;
}

static bool set_csd_hit_test(MosaicWindowSlot *slot, HitTest next) {
    bool enabled = hit_enabled(next);
    if (slot->window && enabled != hit_enabled(slot->hit) &&
        !SDL_SetWindowHitTest(slot->window, enabled ? csd_hit_test : NULL, enabled ? slot : NULL)) {
        return false;
    }
    if (next.rects != slot->hit.rects) free(slot->hit.rects);
    slot->hit = next;
    return true;
}

int32_t mosaic_window_set_csd_resize_border(uint64_t handle, int32_t border_px) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (!slot) return 0;
    if (MOSAIC_MOBILE && slot->window) return 1;
    HitTest next = slot->hit;
    next.border = border_px > 0 ? border_px : 0;
    return set_csd_hit_test(slot, next);
}

int32_t mosaic_window_set_drag_regions(uint64_t handle, const MosaicDragRect *drag, uint64_t n,
                                       const MosaicDragRect *exclude, uint64_t m) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    const size_t limit = SIZE_MAX / sizeof(MosaicDragRect);
    if (!slot || n > limit || m > limit - n || (n && !drag) || (m && !exclude)) return 0;
    HitTest next = { .border = slot->hit.border };
    if (n) {
        next.drag_count = (size_t)n;
        next.total = (size_t)(n + m);
        next.rects = malloc(next.total * sizeof(*drag));
        if (!next.rects) return 0;
        memcpy(next.rects, drag, n * sizeof(*drag));
        if (m) memcpy(next.rects + n, exclude, m * sizeof(*exclude));
    }
    if (set_csd_hit_test(slot, next)) return 1;
    free(next.rects);
    return 0;
}

void mosaic_window_set_min_size(uint64_t handle, int32_t min_w, int32_t min_h) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window && !MOSAIC_MOBILE) {
        SDL_PropertiesID props = SDL_GetWindowProperties(slot->window);
        SDL_SetNumberProperty(props, MOSAIC_MIN_WIDTH_PROPERTY, SDL_max(min_w, 0));
        SDL_SetNumberProperty(props, MOSAIC_MIN_HEIGHT_PROPERTY, SDL_max(min_h, 0));
        apply_min_size(slot->window);
    } else if (slot && slot->virtual_window.id) {
        slot->virtual_window.min_w = min_w;
        slot->virtual_window.min_h = min_h;
    }
}

void mosaic_window_minimize(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->window) {
        SDL_MinimizeWindow(slot->window);
    } else {
        slot->virtual_window.focused = false;
        slot->virtual_window.minimized = true;
    }
}

void mosaic_window_toggle_maximize(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->virtual_window.id) {
        slot->virtual_window.maximized = !slot->virtual_window.maximized;
    } else {
        if (SDL_GetWindowFlags(slot->window) & SDL_WINDOW_MAXIMIZED) {
            SDL_RestoreWindow(slot->window);
        } else {
            SDL_MaximizeWindow(slot->window);
        }
    }
}

int32_t mosaic_platform_open_url(const char *url) {
    if (!url) return 0;
    size_t prefix = !strncmp(url, "https://", 8) ? 8 :
                    !strncmp(url, "http://", 7) || !strncmp(url, "mailto:", 7) ? 7 : 0;
    if (!prefix || !url[prefix]) return 0;
    for (const unsigned char *p = (const unsigned char *)url; *p; ++p)
        if (*p <= 32 || *p == 127) return 0;
    if (g_virtual_count || headless_requested()) {
        SDL_Log("Mosaic headless: open_url (%.*s)", (int)prefix, url);
        return 1;
    }
    return SDL_OpenURL(url);
}

void mosaic_clipboard_set(const char *utf8) {
    if (mosaic_platform_is_headless()) {
        if (!g_virtual_count) return;
        SDL_free(g_clipboard);
        g_clipboard = utf8 ? SDL_strdup(utf8) : NULL;
        return;
    }
    SDL_SetClipboardText(utf8 ? utf8 : "");
}

uint32_t mosaic_clipboard_get(uint8_t *buf, uint32_t cap) {
    if (mosaic_platform_is_headless()) {
        size_t len = g_clipboard ? strlen(g_clipboard) : 0;
        if (buf && len) memcpy(buf, g_clipboard, len < cap ? len : cap);
        return (uint32_t)len;
    }
    if (!SDL_HasClipboardText()) {
        return 0;
    }
    char *txt = SDL_GetClipboardText();
    if (!txt) {
        return 0;
    }
    size_t len = strlen(txt);
    if (buf && cap > 0 && len > 0) {
        size_t copy_n = len < (size_t)cap ? len : (size_t)cap;
        memcpy(buf, txt, copy_n);
    }
    SDL_free(txt);
    return (uint32_t)len;
}

/* SDL owns event text only until the next pump. Deferred events keep their
 * own copy and enter the payload ring only on delivery to the consumer. */
#define TEXT_CAP 256
typedef struct TextPayload {
    uint32_t serial;
    SDL_WindowID window_id;
    char *text;
} TextPayload;

static TextPayload g_text[TEXT_CAP];
static uint32_t g_serial;

uint64_t mosaic_platform_event_text(uint32_t serial, uint8_t *buf, uint64_t cap) {
    const TextPayload *p = &g_text[serial % TEXT_CAP];
    if (!serial || serial != p->serial) return UINT64_MAX;
    size_t len = strlen(p->text);
    if (buf && cap) memcpy(buf, p->text, cap < len ? (size_t)cap : len);
    return len;
}

int32_t mosaic_window_surface(uint64_t handle, MosaicSurfaceHandle *out) {
    if (!out) {
        return 0;
    }
    memset(out, 0, sizeof(*out));
    if (handle == 0) {
        return 0;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->virtual_window.id) {
        out->kind = MOSAIC_SURFACE_HEADLESS;
        return 1;
    }

#if defined(__APPLE__)
    if (slot->metal_view) {
        void *layer = SDL_Metal_GetLayer(slot->metal_view);
        if (layer) {
            out->kind = MOSAIC_SURFACE_METAL;
            out->handle_a = (uint64_t)(uintptr_t)layer;
            return 1;
        }
    }
    return 0;
#elif defined(__ANDROID__)
    SDL_PropertiesID props = SDL_GetWindowProperties(slot->window);
    void *native = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_ANDROID_WINDOW_POINTER, NULL);
    if (!native) return 0;
    /* API 31+. Repeat the hint for every replacement ANativeWindow. The
     * default compatibility and seamless-only strategy both have value 0. */
    struct ANativeWindow;
    typedef int32_t (*SetFrameRate)(struct ANativeWindow *, float, int8_t, int8_t);
    SetFrameRate set_rate = (SetFrameRate)dlsym(RTLD_DEFAULT, "ANativeWindow_setFrameRateWithChangeStrategy");
    if (set_rate) (void)set_rate(native, 120.0f, 0, 0);
    out->kind = MOSAIC_SURFACE_ANDROID;
    out->handle_a = (uint64_t)(uintptr_t)native;
    return 1;
#elif defined(_WIN32)
    SDL_PropertiesID props = SDL_GetWindowProperties(slot->window);
    void *hwnd = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WIN32_HWND_POINTER, NULL);
    void *hinst = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WIN32_INSTANCE_POINTER, NULL);
    if (hwnd) {
        out->kind = MOSAIC_SURFACE_WIN32;
        out->handle_a = (uint64_t)(uintptr_t)hinst;
        out->handle_b = (uint64_t)(uintptr_t)hwnd;
        return 1;
    }
    return 0;
#else
    const char *driver = SDL_GetCurrentVideoDriver();
    SDL_PropertiesID props = SDL_GetWindowProperties(slot->window);
    if (driver && strcmp(driver, "wayland") == 0) {
        void *display = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WAYLAND_DISPLAY_POINTER, NULL);
        void *surface = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_WAYLAND_SURFACE_POINTER, NULL);
        if (display && surface) {
            out->kind = MOSAIC_SURFACE_WAYLAND;
            out->handle_a = (uint64_t)(uintptr_t)display;
            out->handle_b = (uint64_t)(uintptr_t)surface;
            return 1;
        }
    } else if (driver && strcmp(driver, "x11") == 0) {
        void *display = SDL_GetPointerProperty(props, SDL_PROP_WINDOW_X11_DISPLAY_POINTER, NULL);
        int64_t win_id = SDL_GetNumberProperty(props, SDL_PROP_WINDOW_X11_WINDOW_NUMBER, 0);
        if (display && win_id != 0) {
            out->kind = MOSAIC_SURFACE_XLIB;
            out->handle_a = (uint64_t)(uintptr_t)display;
            out->handle_b = (uint64_t)win_id;
            return 1;
        }
    }
    return 0;
#endif
}

void mosaic_window_metrics(uint64_t handle, MosaicWindowMetrics *out) {
    if (!out) {
        return;
    }
    memset(out, 0, sizeof(*out));
    if (handle == 0) {
        out->scale = 1.0f;
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->virtual_window.id) {
        *out = slot->virtual_window.metrics;
        return;
    }

    int lw = 0, lh = 0;
    int pw = 0, ph = 0;
    SDL_GetWindowSize(slot->window, &lw, &lh);
    SDL_GetWindowSizeInPixels(slot->window, &pw, &ph);
    const float scale = window_scale(slot->window, lw, pw);
    const float units = window_units(slot->window);
    if (pw <= 0) pw = lw > 0 ? lw : 1;
    if (ph <= 0) ph = lh > 0 ? lh : 1;
    if (lw <= 0) lw = pw;
    if (lh <= 0) lh = ph;

    /* Match logical viewport to exact physical_size / scale so 1 logical unit * scale == 1 physical pixel. */
    out->logical_width = (float)pw / scale;
    out->logical_height = (float)ph / scale;
    out->physical_width = (uint32_t)pw;
    out->physical_height = (uint32_t)ph;
    out->scale = scale;

    SDL_Rect safe = {0, 0, lw, lh};
    if (SDL_GetWindowSafeArea(slot->window, &safe)) {
        out->safe_left = safe.x / units;
        out->safe_top = safe.y / units;
        out->safe_right = (lw - (safe.x + safe.w)) / units;
        out->safe_bottom = (lh - (safe.y + safe.h)) / units;
        if (out->safe_right < 0.0f) out->safe_right = 0.0f;
        if (out->safe_bottom < 0.0f) out->safe_bottom = 0.0f;
    }
    out->theme = translate_theme(SDL_GetSystemTheme());
}

static bool has_keyboard_focus(SDL_WindowID id) {
    SDL_Window *focused = SDL_GetKeyboardFocus();
    return focused && SDL_GetWindowID(focused) == id;
}

/* Slots are one-based. A device and finger pair stays in its slot until
 * up/cancel, including when several devices reuse the same finger ID. */
typedef struct Contact {
    SDL_TouchID device;
    SDL_FingerID finger;
    SDL_WindowID window_id;
} Contact;

static Contact *g_contacts;
static size_t g_contact_count;

static uint32_t touch_slot(const SDL_TouchFingerEvent *f, SDL_WindowID *owner) {
    size_t vacant = g_contact_count;
    for (size_t i = 0; i < g_contact_count; ++i) {
        Contact *c = &g_contacts[i];
        if (!c->window_id) {
            if (vacant == g_contact_count) vacant = i;
        } else if (c->device == f->touchID && c->finger == f->fingerID) {
            *owner = c->window_id;
            if (f->type == SDL_EVENT_FINGER_UP || f->type == SDL_EVENT_FINGER_CANCELED) {
                c->window_id = 0;
            }
            return (uint32_t)i + 1;
        }
    }
    if (f->type != SDL_EVENT_FINGER_DOWN || !f->windowID) return 0;
    *owner = f->windowID;
    if (vacant == g_contact_count) {
        if (vacant >= UINT32_MAX || vacant >= SIZE_MAX / sizeof(Contact)) return 0;
        Contact *slots = realloc(g_contacts, (vacant + 1) * sizeof(Contact));
        if (!slots) return 0;
        g_contacts = slots;
        ++g_contact_count;
    }
    g_contacts[vacant] = (Contact){ f->touchID, f->fingerID, f->windowID };
    return (uint32_t)vacant + 1;
}

static void set_pointer(MosaicEvent *out, float x, float y) {
    SDL_Window *window = SDL_GetWindowFromID(out->window_id);
    float units = window ? window_units(window) : 1.0f;
    out->a = x / units;
    out->b = y / units;
}

static int32_t translate_sdl_event(const SDL_Event *ev, MosaicEvent *out, char **text_copy) {
    memset(out, 0, sizeof(*out));
    if (ev->type == g_lifecycle_event) {
        out->kind = (uint32_t)ev->user.code;
        if (out->kind == MOSAIC_EV_LOW_MEMORY) return 1;
        if (out->kind == g_last_transition) return 0;
        g_last_transition = out->kind;
        if (out->kind == MOSAIC_EV_APP_SUSPENDED) {
            for (size_t i = 0; i < g_contact_count; ++i) g_contacts[i].window_id = 0;
        }
        return 1;
    }
    if (ev->type >= SDL_EVENT_USER && ev->type == mosaic_platform_a11y_event_type()) {
        out->window_id = ev->user.windowID;
        if (!ev->user.code) {
            out->kind = MOSAIC_EVENT_REDRAW_REQUESTED;
            return 1;
        }
        MosaicA11yAction action;
        if (!mosaic_platform_a11y_next_action((uintptr_t)ev->user.data1, &action)) return 0;
        out->kind = MOSAIC_EVENT_A11Y_ACTION;
        out->u0 = action.kind;
        out->u1 = (uint32_t)action.target;
        out->u3 = (uint32_t)(action.target >> 32);
        *text_copy = action.value;
        return 1;
    }
    switch (ev->type) {
        case SDL_EVENT_QUIT:
            out->kind = MOSAIC_EV_CLOSE_REQUESTED;
            out->window_id = 0;
            return 1;
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
            if (!ev->window.windowID) return 0;
            out->kind = MOSAIC_EV_CLOSE_REQUESTED;
            out->window_id = (uint32_t)ev->window.windowID;
            return 1;

        case SDL_EVENT_WINDOW_MOUSE_ENTER:
            apply_window_cursor(SDL_GetWindowFromID(ev->window.windowID));
            return 0;
        case SDL_EVENT_WINDOW_MOUSE_LEAVE:
            out->kind = MOSAIC_EV_POINTER_LEAVE;
            out->window_id = (uint32_t)ev->window.windowID;
            return 1;

        case SDL_EVENT_WINDOW_SAFE_AREA_CHANGED:
            out->kind = MOSAIC_EVENT_SAFE_AREA_CHANGED;
            out->window_id = ev->window.windowID;
            return 1;

        case SDL_EVENT_WINDOW_RESIZED:
        case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
        case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED: {
            SDL_Window *win = SDL_GetWindowFromID(ev->window.windowID);
            int lw = 0, lh = 0, pw = 0, ph = 0;
            float scale = 1.0f;
            if (win) {
#ifdef SDL_PLATFORM_WINDOWS
                if (ev->type == SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED) follow_display_scale(win);
#endif
                SDL_GetWindowSize(win, &lw, &lh);
                SDL_GetWindowSizeInPixels(win, &pw, &ph);
                scale = window_scale(win, lw, pw);
            }
            uint32_t upw = (uint32_t)(pw > 0 ? pw : (lw > 0 ? lw : 1));
            uint32_t uph = (uint32_t)(ph > 0 ? ph : (lh > 0 ? lh : 1));
            out->kind = MOSAIC_EVENT_RESIZED;
            out->window_id = (uint32_t)ev->window.windowID;
            out->a = (float)upw / scale;
            out->b = (float)uph / scale;
            out->c = scale;
            out->u0 = upw;
            out->u1 = uph;
            return 1;
        }

        case SDL_EVENT_WINDOW_MOVED:
        case SDL_EVENT_WINDOW_EXPOSED:
            out->kind = MOSAIC_EVENT_REDRAW_REQUESTED;
            out->window_id = (uint32_t)ev->window.windowID;
            return 1;

        case SDL_EVENT_WINDOW_FOCUS_GAINED:
            out->kind = MOSAIC_EVENT_FOCUS_CHANGED;
            out->window_id = (uint32_t)ev->window.windowID;
            out->u0 = 1;
            return 1;

        case SDL_EVENT_WINDOW_FOCUS_LOST:
            /* SDL releases capture on focus loss. A queued event must not
             * release capture acquired since then by another window. */
            out->kind = MOSAIC_EVENT_FOCUS_CHANGED;
            out->window_id = (uint32_t)ev->window.windowID;
            out->u0 = 0;
            return 1;

        case SDL_EVENT_SYSTEM_THEME_CHANGED:
            out->kind = MOSAIC_EVENT_THEME_CHANGED;
            out->window_id = 0;
            out->u0 = translate_theme(SDL_GetSystemTheme());
            return 1;

        /* Runtime maps the primary finger itself. Ignore SDL's duplicate mouse stream. */
        case SDL_EVENT_MOUSE_MOTION:
            if (ev->motion.which == SDL_TOUCH_MOUSEID) return 0;
            out->kind = MOSAIC_EVENT_POINTER_MOVE;
            out->window_id = (uint32_t)ev->motion.windowID;
            set_pointer(out, ev->motion.x, ev->motion.y);
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_DOWN:
            if (ev->button.which == SDL_TOUCH_MOUSEID) return 0;
            if (has_keyboard_focus(ev->button.windowID)) {
                SDL_CaptureMouse(true);
            }
            out->kind = MOSAIC_EVENT_POINTER_DOWN;
            out->window_id = (uint32_t)ev->button.windowID;
            set_pointer(out, ev->button.x, ev->button.y);
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_UP:
            if (ev->button.which == SDL_TOUCH_MOUSEID) return 0;
            if (has_keyboard_focus(ev->button.windowID) && SDL_GetMouseState(NULL, NULL) == 0) {
                SDL_CaptureMouse(false);
            }
            out->kind = MOSAIC_EVENT_POINTER_UP;
            out->window_id = (uint32_t)ev->button.windowID;
            set_pointer(out, ev->button.x, ev->button.y);
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_WHEEL:
            out->kind = MOSAIC_EVENT_SCROLL;
            out->window_id = (uint32_t)ev->wheel.windowID;
            out->a = ev->wheel.x;
            out->b = ev->wheel.y;
            out->c = (float)ev->wheel.integer_x;
            out->d = (float)ev->wheel.integer_y;
            out->u0 = (ev->wheel.integer_x != 0 || ev->wheel.integer_y != 0) ? 1u : 0u;
            return 1;

        case SDL_EVENT_KEY_DOWN:
            out->kind = MOSAIC_EVENT_KEY_DOWN;
            out->window_id = (uint32_t)ev->key.windowID;
            out->u0 = (uint32_t)ev->key.key;
            out->u1 = (uint32_t)ev->key.scancode;
            out->u2 = (uint32_t)ev->key.mod;
            out->u3 = ev->key.repeat ? 1u : 0u;
            return 1;

        case SDL_EVENT_KEY_UP:
            out->kind = MOSAIC_EVENT_KEY_UP;
            out->window_id = (uint32_t)ev->key.windowID;
            out->u0 = (uint32_t)ev->key.key;
            out->u1 = (uint32_t)ev->key.scancode;
            out->u2 = (uint32_t)ev->key.mod;
            out->u3 = 0u;
            return 1;

        case SDL_EVENT_TEXT_INPUT:
            if (ev->text.text && ev->text.text[0] != '\0') {
                const char *text = ev->text.text;
                *text_copy = SDL_strdup(text);
                out->kind = MOSAIC_EVENT_TEXT_CHAR;
                out->window_id = (uint32_t)ev->text.windowID;
                out->u0 = SDL_StepUTF8(&text, NULL);
                return 1;
            }
            return 0;

        case SDL_EVENT_TEXT_EDITING: {
            const char *txt = ev->edit.text ? ev->edit.text : "";
            *text_copy = SDL_strdup(txt);
            size_t count = SDL_utf8strlen(txt);
            uint32_t cursor = ev->edit.start > 0 ? (uint32_t)ev->edit.start : 0;
            uint32_t length = ev->edit.length > 0 ? (uint32_t)ev->edit.length : 0;
            if (cursor > count) cursor = (uint32_t)count;
            if (length > count - cursor) length = (uint32_t)(count - cursor);
            out->kind = MOSAIC_EVENT_TEXT_EDITING;
            out->window_id = ev->edit.windowID;
            out->u0 = cursor;
            out->u1 = length;
            return 1;
        }

#if SDL_VERSION_ATLEAST(3, 4, 0)
        case SDL_EVENT_PINCH_BEGIN:
        case SDL_EVENT_PINCH_UPDATE:
        case SDL_EVENT_PINCH_END:
            out->kind = MOSAIC_EVENT_PINCH;
            out->window_id = ev->pinch.windowID;
            out->a = ev->pinch.scale;
            out->u0 = ev->type - SDL_EVENT_PINCH_BEGIN;
            return 1;
#endif

        case SDL_EVENT_FINGER_DOWN:
        case SDL_EVENT_FINGER_MOTION:
        case SDL_EVENT_FINGER_CANCELED:
        case SDL_EVENT_FINGER_UP: {
            if (g_last_transition == MOSAIC_EV_APP_SUSPENDED) return 0;
            out->u0 = touch_slot(&ev->tfinger, &out->window_id);
            if (!out->u0) return 0;
            out->kind = (ev->type == SDL_EVENT_FINGER_DOWN) ? MOSAIC_EVENT_TOUCH_DOWN
                      : (ev->type == SDL_EVENT_FINGER_MOTION) ? MOSAIC_EVENT_TOUCH_MOVE
                      : (ev->type == SDL_EVENT_FINGER_UP) ? MOSAIC_EVENT_TOUCH_UP
                      : MOSAIC_EVENT_TOUCH_CANCEL;
            out->a = ev->tfinger.x;
            out->b = ev->tfinger.y;
            out->c = ev->tfinger.pressure;
            return 1;
        }

        default:
            return 0;
    }
}

#define QUEUE_CAP 4096
typedef struct PendingEvent {
    MosaicEvent event;
    char *text;
    uint64_t quit_generation;
} PendingEvent;

static PendingEvent g_pending[QUEUE_CAP];
static size_t g_head, g_pending_count;
static uint64_t g_quits;

static PendingEvent *pending_at(size_t offset) {
    return &g_pending[(g_head + offset) % QUEUE_CAP];
}

static void purge_window_events(SDL_WindowID id, bool last) {
    size_t kept = 0;
    for (size_t i = 0; i < g_pending_count; ++i) {
        PendingEvent *p = pending_at(i);
        if (last || p->event.window_id == id) SDL_free(p->text);
        else *pending_at(kept++) = *p;
    }
    g_pending_count = kept;
    for (size_t i = 0; i < TEXT_CAP; ++i) {
        if (last || g_text[i].window_id == id) {
            SDL_free(g_text[i].text);
            g_text[i] = (TextPayload){0};
        }
    }
    for (size_t i = 0; i < g_contact_count; ++i) {
        if (g_contacts[i].window_id == id) g_contacts[i].window_id = 0;
    }
    if (last) {
        free(g_contacts);
        g_contacts = NULL;
        g_contact_count = 0;
        g_quits = 0;
    }
}

static PendingEvent take_pending(size_t index) {
    PendingEvent p = *pending_at(index);
    /* Shift the shorter side. Normal FIFO delivery needs no copies. */
    if (index < g_pending_count / 2) {
        for (size_t i = index; i > 0; --i) *pending_at(i) = *pending_at(i - 1);
        g_head = (g_head + 1) % QUEUE_CAP;
    } else {
        for (size_t i = index; i + 1 < g_pending_count; ++i) *pending_at(i) = *pending_at(i + 1);
    }
    --g_pending_count;
    return p;
}

static void enqueue(PendingEvent p) {
    bool move = p.event.kind == MOSAIC_EVENT_POINTER_MOVE;
    if (move && g_pending_count) {
        PendingEvent *tail = pending_at(g_pending_count - 1);
        if (tail->event.kind == p.event.kind && tail->event.window_id == p.event.window_id &&
            tail->quit_generation == p.quit_generation) {
            *tail = p;
            return;
        }
    }
    if (g_pending_count == QUEUE_CAP) {
        size_t i = 0;
        while (i < QUEUE_CAP && pending_at(i)->event.kind != MOSAIC_EVENT_POINTER_MOVE) ++i;
        if (i == QUEUE_CAP && move) return;
        PendingEvent old = take_pending(i == QUEUE_CAP ? 0 : i);
        SDL_free(old.text);
    }
    *pending_at(g_pending_count++) = p;
}

void mosaic_headless_enqueue(MosaicEvent event, char *text) {
    if (!event.window_id && event.kind == MOSAIC_EVENT_QUIT) ++g_quits;
    else enqueue((PendingEvent){event, text, g_quits});
}

static int32_t deliver(PendingEvent p, MosaicEvent *out) {
    *out = p.event;
    if (p.text) {
        if (++g_serial == 0) ++g_serial;
        TextPayload *entry = &g_text[g_serial % TEXT_CAP];
        SDL_free(entry->text);
        *entry = (TextPayload){ g_serial, out->window_id, p.text };
        out->u2 = g_serial;
    }
    return 1;
}

int32_t mosaic_platform_host_event(const uint8_t *event, MosaicEvent *out) {
    const SDL_Event *ev = (const SDL_Event *)event;
    if (!ev || !out || ev->type == g_lifecycle_event) return 0;
    /* SDL_AppEvent gets the original notification. Ignore the polling copy
     * from watch_lifecycle, especially for non-idempotent low-memory events. */
    SDL_Event transition = {0};
    transition.user.code = (Sint32)lifecycle_kind(ev->type);
    if (transition.user.code) {
        transition.type = g_lifecycle_event;
        ev = &transition;
    }
    PendingEvent p = {0};
    if (!translate_sdl_event(ev, &p.event, &p.text)) return 0;
    return deliver(p, out);
}

static bool accepts(const uint32_t *ids, uint64_t n, uint32_t id) {
    if (!id) return true;
    for (uint64_t i = 0; i < n; ++i) {
        if (ids[i] == id) return true;
    }
    return false;
}

/* Keep quit in order relative to deferred events without knowing all consumers. */
static int32_t next_event(const uint32_t *ids, uint64_t n, uint64_t *quit_seen,
                          int32_t timeout_ms, MosaicEvent *out) {
    if (!out || !quit_seen || (n && !ids)) return 0;
    if (*quit_seen > g_quits) *quit_seen = 0;
    for (size_t i = 0; i < g_pending_count; ++i) {
        const PendingEvent *p = pending_at(i);
        if (*quit_seen < p->quit_generation) break;
        if (accepts(ids, n, p->event.window_id)) return deliver(take_pending(i), out);
    }
    if (*quit_seen < g_quits) {
        ++*quit_seen;
        *out = (MosaicEvent){ .kind = MOSAIC_EVENT_QUIT };
        return 1;
    }

    if (g_virtual_count) {
        if (timeout_ms) SDL_Delay(timeout_ms < 0 || timeout_ms > 16 ? 16 : (Uint32)timeout_ms);
        *out = (MosaicEvent){0};
        return 0;
    }

    Uint64 start = timeout_ms > 0 ? SDL_GetTicks() : 0;
    SDL_Event ev;
    for (;;) {
        if (timeout_ms == 0) {
            if (!SDL_PollEvent(&ev)) break;
        } else if (timeout_ms < 0) {
            if (!SDL_WaitEvent(&ev)) break;
        } else {
            Uint64 elapsed = SDL_GetTicks() - start;
            if (elapsed >= (Uint64)timeout_ms ||
                !SDL_WaitEventTimeout(&ev, timeout_ms - (int32_t)elapsed)) break;
        }
        PendingEvent p = { .quit_generation = g_quits };
        if (!translate_sdl_event(&ev, &p.event, &p.text)) continue;
        if (ev.type == SDL_EVENT_QUIT) {
            ++g_quits;
            *quit_seen = g_quits;
        }
        if (accepts(ids, n, p.event.window_id)) return deliver(p, out);
        enqueue(p);
    }
    *out = (MosaicEvent){0};
    return 0;
}

int32_t mosaic_platform_poll_event_for(const uint32_t *ids, uint64_t n, uint64_t *quit_seen, MosaicEvent *out) {
    return next_event(ids, n, quit_seen, 0, out);
}

int32_t mosaic_platform_wait_event_for(const uint32_t *ids, uint64_t n, uint64_t *quit_seen,
                                       int32_t timeout_ms, MosaicEvent *out) {
    return next_event(ids, n, quit_seen, timeout_ms, out);
}

uint64_t mosaic_platform_now_ns(void) {
    return SDL_GetTicksNS();
}
