#include "mosaic_platform.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#ifdef __APPLE__
#include <SDL3/SDL_metal.h>
#endif

#define MOSAIC_CURSOR_COUNT 9

typedef struct MosaicWindowSlot {
    SDL_Window *window;
#ifdef __APPLE__
    SDL_MetalView metal_view;
#endif
} MosaicWindowSlot;

static int g_sdl_refcount = 0;
static SDL_Cursor *g_cursors[MOSAIC_CURSOR_COUNT] = {0};
static char g_last_preedit[512] = {0};
static uint32_t g_last_preedit_len = 0;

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

void mosaic_window_destroy(uint64_t handle) {
    if (handle == 0) {
        return;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
#ifdef __APPLE__
    if (slot->metal_view) {
        SDL_Metal_DestroyView(slot->metal_view);
        slot->metal_view = NULL;
    }
#endif
    if (slot->window) {
        SDL_DestroyWindow(slot->window);
        slot->window = NULL;
    }
    free(slot);
    if (g_sdl_refcount > 0) {
        g_sdl_refcount--;
        if (g_sdl_refcount == 0) {
            destroy_cached_cursors();
            SDL_Quit();
        }
    }
}

uint32_t mosaic_window_id(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    MosaicWindowSlot *slot = (MosaicWindowSlot *)(uintptr_t)handle;
    return slot->window ? (uint32_t)SDL_GetWindowID(slot->window) : 0u;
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

void mosaic_window_set_cursor(uint64_t handle, uint32_t cursor_kind) {
    (void)handle;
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

static int32_t translate_sdl_event(const SDL_Event *ev, MosaicEvent *out) {
    memset(out, 0, sizeof(*out));
    switch (ev->type) {
        case SDL_EVENT_QUIT:
            out->kind = MOSAIC_EVENT_QUIT;
            out->window_id = 0;
            return 1;
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
            out->kind = MOSAIC_EVENT_QUIT;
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
            SDL_CaptureMouse(false);
            out->kind = MOSAIC_EVENT_FOCUS_CHANGED;
            out->window_id = (uint32_t)ev->window.windowID;
            out->u0 = 0;
            return 1;

        case SDL_EVENT_SYSTEM_THEME_CHANGED:
            out->kind = MOSAIC_EVENT_THEME_CHANGED;
            out->window_id = 0;
            out->u0 = translate_theme(SDL_GetSystemTheme());
            return 1;

        case SDL_EVENT_MOUSE_MOTION:
            out->kind = MOSAIC_EVENT_POINTER_MOVE;
            out->window_id = (uint32_t)ev->motion.windowID;
            out->a = ev->motion.x;
            out->b = ev->motion.y;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_DOWN:
            SDL_CaptureMouse(true);
            out->kind = MOSAIC_EVENT_POINTER_DOWN;
            out->window_id = (uint32_t)ev->button.windowID;
            out->a = ev->button.x;
            out->b = ev->button.y;
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_UP:
            if (SDL_GetMouseState(NULL, NULL) == 0) {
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
                const unsigned char *s = (const unsigned char *)ev->text.text;
                uint32_t cp = s[0];
                if ((cp & 0xE0) == 0xC0 && s[1]) {
                    cp = ((cp & 0x1Fu) << 6) | (s[1] & 0x3Fu);
                } else if ((cp & 0xF0) == 0xE0 && s[1] && s[2]) {
                    cp = ((cp & 0x0Fu) << 12) | ((s[1] & 0x3Fu) << 6) | (s[2] & 0x3Fu);
                } else if ((cp & 0xF8) == 0xF0 && s[1] && s[2] && s[3]) {
                    cp = ((cp & 0x07u) << 18) | ((s[1] & 0x3Fu) << 12) | ((s[2] & 0x3Fu) << 6) | (s[3] & 0x3Fu);
                }
                out->kind = MOSAIC_EVENT_TEXT_CHAR;
                out->window_id = (uint32_t)ev->text.windowID;
                out->u0 = cp;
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
