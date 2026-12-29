#include "mosaic_platform.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#ifdef __APPLE__
#include <SDL3/SDL_metal.h>
#endif

#define MOSAIC_CURSOR_COUNT (MOSAIC_CURSOR_RESIZE_NESW + 1)
#define MOSAIC_CURSOR_PROPERTY "mosaic.cursor_kind"

typedef struct MosaicWindowSlot {
    SDL_Window *window;
    int32_t csd_resize_border_px;
    int csd_cursor_draggable;
#ifdef __APPLE__
    SDL_MetalView metal_view;
#endif
} MosaicWindowSlot;

static int g_sdl_refcount = 0;
static SDL_Cursor *g_cursors[MOSAIC_CURSOR_COUNT] = {0};
static char g_last_preedit[512] = {0};
static uint32_t g_last_preedit_len = 0;
static SDL_WindowID g_preedit_window = 0;
static char g_last_text_input[512] = {0};
static size_t g_last_text_input_len = 0;
static char *g_long_text_input = NULL;
static SDL_WindowID g_text_input_window = 0;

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
    if (g_sdl_refcount == 0) {
        /* Prefer native Wayland over XWayland when WAYLAND_DISPLAY is active so HiDPI / fractional
         * scaling compositors (Niri, Hyprland, Sway, GNOME, KDE) provide native physical buffers
         * instead of bilinearly upscaling a 1x XWayland surface. */
        if (getenv("WAYLAND_DISPLAY") && !getenv("SDL_VIDEO_DRIVER")) {
            SDL_SetHint(SDL_HINT_VIDEO_DRIVER, "wayland,x11");
        }
        SDL_SetHint(SDL_HINT_VIDEO_WAYLAND_SCALE_TO_DISPLAY, "0");
        if (!SDL_Init(SDL_INIT_VIDEO)) {
            return 0;
        }
    }

    SDL_WindowFlags sdl_flags = SDL_WINDOW_HIGH_PIXEL_DENSITY;
    if (flags & MOSAIC_WINDOW_RESIZABLE) {
        sdl_flags |= SDL_WINDOW_RESIZABLE;
    }
    if (flags & MOSAIC_WINDOW_TRANSPARENT) {
        sdl_flags |= SDL_WINDOW_TRANSPARENT;
    }
    if (flags & MOSAIC_WINDOW_BORDERLESS) {
        sdl_flags |= SDL_WINDOW_BORDERLESS;
    }
#ifdef __APPLE__
    sdl_flags |= SDL_WINDOW_METAL;
#endif

    SDL_Window *win = SDL_CreateWindow(title ? title : "Mosaic", width, height, sdl_flags);
    if (!win) {
        if (g_sdl_refcount == 0) {
            SDL_Quit();
        }
        return 0;
    }

    MosaicWindowSlot *slot = (MosaicWindowSlot *)calloc(1, sizeof(MosaicWindowSlot));
    if (!slot) {
        SDL_DestroyWindow(win);
        if (g_sdl_refcount == 0) {
            SDL_Quit();
        }
        return 0;
    }
    slot->window = win;
#ifdef __APPLE__
    slot->metal_view = SDL_Metal_CreateView(win);
#endif

    g_sdl_refcount++;
    return (uint64_t)(uintptr_t)slot;
}

void mosaic_window_close(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    SDL_WindowID id = SDL_GetWindowID(slot->window);
    if (slot->csd_resize_border_px > 0 || slot->csd_cursor_draggable) {
        SDL_SetWindowHitTest(slot->window, NULL, NULL);
    }
#ifdef __APPLE__
    if (slot->metal_view) {
        SDL_Metal_DestroyView(slot->metal_view);
        slot->metal_view = NULL;
    }
#endif
    /* SDL owns the title and window properties. The callback data lives until
     * destruction completes. Only invalidate text owned by this window. */
    SDL_DestroyWindow(slot->window);
    free(slot);
    g_sdl_refcount--;
    if (g_preedit_window == id || g_sdl_refcount == 0) {
        g_last_preedit_len = 0;
        g_preedit_window = 0;
    }
    if (g_text_input_window == id || g_sdl_refcount == 0) {
        SDL_free(g_long_text_input);
        g_long_text_input = NULL;
        g_last_text_input_len = 0;
        g_text_input_window = 0;
    }
    if (g_sdl_refcount == 0) {
        destroy_cached_cursors();
        SDL_Quit();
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
    return slot->window ? (uint32_t)SDL_GetWindowID(slot->window) : 0u;
}

void mosaic_window_focus(uint64_t handle) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        SDL_RaiseWindow(slot->window);
    }
}

void mosaic_window_position(uint64_t handle, MosaicWindowPosition *out) {
    if (!out) return;
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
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
    }
}

void mosaic_window_set_title(uint64_t handle, const char *title) {
    if (handle == 0 || !title) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->window) {
        SDL_SetWindowTitle(slot->window, title);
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
    SDL_Rect r = {x, y, w > 0 ? w : 1, h > 0 ? h : 1};
    SDL_SetTextInputArea(slot->window, &r, cursor);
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
    }
}

static SDL_HitTestResult SDLCALL csd_hit_test(SDL_Window *window, const SDL_Point *point, void *data) {
    const MosaicWindowSlot *slot = data;
    const int border = slot->csd_resize_border_px;
    int width, height;
    if (border > 0 && SDL_GetWindowSize(window, &width, &height)) {
        const bool left = point->x < border;
        const bool right = point->x >= width - border;
        const bool top = point->y < border;
        const bool bottom = point->y >= height - border;
        if (top && left) return SDL_HITTEST_RESIZE_TOPLEFT;
        if (top && right) return SDL_HITTEST_RESIZE_TOPRIGHT;
        if (bottom && left) return SDL_HITTEST_RESIZE_BOTTOMLEFT;
        if (bottom && right) return SDL_HITTEST_RESIZE_BOTTOMRIGHT;
        if (top) return SDL_HITTEST_RESIZE_TOP;
        if (bottom) return SDL_HITTEST_RESIZE_BOTTOM;
        if (left) return SDL_HITTEST_RESIZE_LEFT;
        if (right) return SDL_HITTEST_RESIZE_RIGHT;
    }
    return slot->csd_cursor_draggable ? SDL_HITTEST_DRAGGABLE : SDL_HITTEST_NORMAL;
}

static void set_csd_hit_test(MosaicWindowSlot *slot, int32_t border, int draggable) {
    const bool was_enabled = slot->csd_resize_border_px > 0 || slot->csd_cursor_draggable;
    const bool enabled = border > 0 || draggable;
    slot->csd_resize_border_px = border;
    slot->csd_cursor_draggable = draggable;
    /* A pointer move only changes the callback data while a border is active. */
    if (enabled != was_enabled) {
        SDL_SetWindowHitTest(slot->window, enabled ? csd_hit_test : NULL, enabled ? slot : NULL);
    }
}

void mosaic_window_set_csd_resize_border(uint64_t handle, int32_t border_px) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        set_csd_hit_test(slot, border_px > 0 ? border_px : 0, slot->csd_cursor_draggable);
    }
}

void mosaic_window_set_cursor_draggable(uint64_t handle, uint32_t draggable) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        set_csd_hit_test(slot, slot->csd_resize_border_px, draggable != 0);
    }
}

void mosaic_window_set_min_size(uint64_t handle, int32_t min_w, int32_t min_h) {
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot && slot->window) {
        SDL_SetWindowMinimumSize(slot->window, min_w > 0 ? min_w : 0, min_h > 0 ? min_h : 0);
    }
}

void mosaic_window_minimize(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->window) {
        SDL_MinimizeWindow(slot->window);
    }
}

void mosaic_window_toggle_maximize(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    if (slot->window) {
        if (SDL_GetWindowFlags(slot->window) & SDL_WINDOW_MAXIMIZED) {
            SDL_RestoreWindow(slot->window);
        } else {
            SDL_MaximizeWindow(slot->window);
        }
    }
}

void mosaic_clipboard_set(const char *utf8) {
    SDL_SetClipboardText(utf8 ? utf8 : "");
}

uint32_t mosaic_clipboard_get(uint8_t *buf, uint32_t cap) {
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

uint32_t mosaic_platform_last_preedit(uint8_t *buf, uint32_t cap) {
    if (buf && cap > 0 && g_last_preedit_len > 0) {
        uint32_t n = g_last_preedit_len < cap ? g_last_preedit_len : cap;
        memcpy(buf, g_last_preedit, n);
    }
    return g_last_preedit_len;
}

/* The event owns its text. Keep short commits inline and preserve longer ones
 * intact, including scalars that straddle the inline buffer boundary. */
static void remember_text_input(const char *text) {
    SDL_free(g_long_text_input);
    g_long_text_input = NULL;
    g_last_text_input_len = strlen(text);
    if (g_last_text_input_len < sizeof(g_last_text_input)) {
        memcpy(g_last_text_input, text, g_last_text_input_len + 1);
    } else {
        g_long_text_input = SDL_strdup(text);
        if (!g_long_text_input) {
            g_last_text_input_len = SDL_utf8strlcpy(g_last_text_input, text, sizeof(g_last_text_input));
        }
    }
}

size_t mosaic_text_input_len(void) {
    return g_last_text_input_len;
}

size_t mosaic_text_input_copy(uint8_t *buf, size_t cap) {
    if (!buf || !cap) return 0;
    size_t n = g_last_text_input_len < cap ? g_last_text_input_len : cap;
    memcpy(buf, g_long_text_input ? g_long_text_input : g_last_text_input, n);
    return n;
}

uint64_t mosaic_platform_last_text_input(uint8_t *buf, uint64_t cap) {
    size_t len = mosaic_text_input_len();
    if (!cap) return len;
    return mosaic_text_input_copy(buf, cap < len ? (size_t)cap : len);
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
    if (!slot->window) {
        return 0;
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
    if (!slot->window) {
        out->scale = 1.0f;
        return;
    }

    int lw = 0, lh = 0;
    int pw = 0, ph = 0;
    SDL_GetWindowSize(slot->window, &lw, &lh);
    SDL_GetWindowSizeInPixels(slot->window, &pw, &ph);
    float scale = SDL_GetWindowPixelDensity(slot->window);
    if (scale <= 0.0f && lw > 0 && pw > 0) {
        scale = (float)pw / (float)lw;
    }
    if (scale <= 0.0f) {
        scale = SDL_GetWindowDisplayScale(slot->window);
    }
    if (scale <= 0.0f) {
        scale = 1.0f;
    }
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
        out->safe_left = (float)safe.x;
        out->safe_top = (float)safe.y;
        out->safe_right = (float)(lw - (safe.x + safe.w));
        out->safe_bottom = (float)(lh - (safe.y + safe.h));
        if (out->safe_right < 0.0f) out->safe_right = 0.0f;
        if (out->safe_bottom < 0.0f) out->safe_bottom = 0.0f;
    }
    out->theme = translate_theme(SDL_GetSystemTheme());
}

static bool has_keyboard_focus(SDL_WindowID id) {
    SDL_Window *focused = SDL_GetKeyboardFocus();
    return focused && SDL_GetWindowID(focused) == id;
}

static int32_t translate_sdl_event(const SDL_Event *ev, MosaicEvent *out) {
    memset(out, 0, sizeof(*out));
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

        case SDL_EVENT_WINDOW_RESIZED:
        case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
        case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED: {
            SDL_Window *win = SDL_GetWindowFromID(ev->window.windowID);
            int lw = 0, lh = 0, pw = 0, ph = 0;
            float scale = 1.0f;
            if (win) {
                SDL_GetWindowSize(win, &lw, &lh);
                SDL_GetWindowSizeInPixels(win, &pw, &ph);
                scale = SDL_GetWindowPixelDensity(win);
                if (scale <= 0.0f && lw > 0 && pw > 0) {
                    scale = (float)pw / (float)lw;
                }
                if (scale <= 0.0f) {
                    scale = SDL_GetWindowDisplayScale(win);
                }
            }
            if (scale <= 0.0f) scale = 1.0f;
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
            out->a = ev->motion.x;
            out->b = ev->motion.y;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_DOWN:
            if (ev->button.which == SDL_TOUCH_MOUSEID) return 0;
            if (has_keyboard_focus(ev->button.windowID)) {
                SDL_CaptureMouse(true);
            }
            out->kind = MOSAIC_EVENT_POINTER_DOWN;
            out->window_id = (uint32_t)ev->button.windowID;
            out->a = ev->button.x;
            out->b = ev->button.y;
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_UP:
            if (ev->button.which == SDL_TOUCH_MOUSEID) return 0;
            if (has_keyboard_focus(ev->button.windowID) && SDL_GetMouseState(NULL, NULL) == 0) {
                SDL_CaptureMouse(false);
            }
            out->kind = MOSAIC_EVENT_POINTER_UP;
            out->window_id = (uint32_t)ev->button.windowID;
            out->a = ev->button.x;
            out->b = ev->button.y;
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
                remember_text_input(text);
                g_text_input_window = ev->text.windowID;
                out->kind = MOSAIC_EVENT_TEXT_CHAR;
                out->window_id = (uint32_t)ev->text.windowID;
                out->u0 = SDL_StepUTF8(&text, NULL);
                return 1;
            }
            return 0;

        case SDL_EVENT_TEXT_EDITING: {
            const char *txt = ev->edit.text ? ev->edit.text : "";
            size_t len = strlen(txt);
            if (len >= sizeof(g_last_preedit)) len = sizeof(g_last_preedit) - 1;
            memcpy(g_last_preedit, txt, len);
            g_last_preedit[len] = '\0';
            g_last_preedit_len = (uint32_t)len;
            g_preedit_window = ev->edit.windowID;
            out->kind = MOSAIC_EVENT_TEXT_EDITING;
            out->window_id = (uint32_t)ev->edit.windowID;
            out->u0 = (uint32_t)(ev->edit.start >= 0 ? ev->edit.start : 0);
            out->u1 = (uint32_t)(ev->edit.length >= 0 ? ev->edit.length : 0);
            return 1;
        }

        case SDL_EVENT_FINGER_DOWN:
        case SDL_EVENT_FINGER_MOTION:
        case SDL_EVENT_FINGER_UP: {
            out->kind = (ev->type == SDL_EVENT_FINGER_DOWN) ? MOSAIC_EVENT_TOUCH_DOWN
                      : (ev->type == SDL_EVENT_FINGER_MOTION) ? MOSAIC_EVENT_TOUCH_MOVE
                      : MOSAIC_EVENT_TOUCH_UP;
            out->window_id = (uint32_t)ev->tfinger.windowID;
            out->u0 = (uint32_t)(ev->tfinger.fingerID & 0xFFFFFFFFu);
            out->a = ev->tfinger.x;
            out->b = ev->tfinger.y;
            out->c = ev->tfinger.pressure;
            return 1;
        }

        default:
            return 0;
    }
}

int32_t mosaic_platform_poll_event(MosaicEvent *out) {
    if (!out) {
        return 0;
    }
    SDL_Event ev;
    while (SDL_PollEvent(&ev)) {
        if (translate_sdl_event(&ev, out)) {
            return 1;
        }
    }
    memset(out, 0, sizeof(*out));
    return 0;
}

int32_t mosaic_platform_wait_event(int32_t timeout_ms, MosaicEvent *out) {
    if (!out) {
        return 0;
    }
    SDL_Event ev;
    if (timeout_ms < 0) {
        while (SDL_WaitEvent(&ev)) {
            if (translate_sdl_event(&ev, out)) {
                return 1;
            }
        }
        memset(out, 0, sizeof(*out));
        return 0;
    }
    if (SDL_WaitEventTimeout(&ev, timeout_ms)) {
        if (translate_sdl_event(&ev, out)) {
            return 1;
        }
        return mosaic_platform_poll_event(out);
    }
    memset(out, 0, sizeof(*out));
    return 0;
}

uint64_t mosaic_platform_now_ns(void) {
    return SDL_GetTicksNS();
}
