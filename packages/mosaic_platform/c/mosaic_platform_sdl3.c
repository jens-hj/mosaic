#include "mosaic_platform.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#ifdef __APPLE__
#include <SDL3/SDL_metal.h>
#endif

typedef struct MosaicWindowSlot {
    SDL_Window *window;
#ifdef __APPLE__
    SDL_MetalView metal_view;
#endif
} MosaicWindowSlot;

static int g_sdl_refcount = 0;

static uint32_t translate_theme(SDL_SystemTheme t) {
    switch (t) {
        case SDL_SYSTEM_THEME_LIGHT: return MOSAIC_THEME_LIGHT;
        case SDL_SYSTEM_THEME_DARK: return MOSAIC_THEME_DARK;
        default: return MOSAIC_THEME_UNKNOWN;
    }
}

uint64_t mosaic_window_create(const char *title, int32_t width, int32_t height, uint32_t flags) {
    if (g_sdl_refcount == 0) {
        SDL_SetHint(SDL_HINT_VIDEO_WAYLAND_SCALE_TO_DISPLAY, "1");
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
            SDL_Quit();
        }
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
    float scale = SDL_GetWindowDisplayScale(slot->window);
    if (scale <= 0.0f) {
        scale = (lw > 0 && pw > 0) ? ((float)pw / (float)lw) : 1.0f;
    }
    if (pw <= 0) pw = lw > 0 ? lw : 1;
    if (ph <= 0) ph = lh > 0 ? lh : 1;
    if (lw <= 0) lw = pw;
    if (lh <= 0) lh = ph;

    out->logical_width = (float)lw;
    out->logical_height = (float)lh;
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
        case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
            out->kind = MOSAIC_EVENT_QUIT;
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
                scale = SDL_GetWindowDisplayScale(win);
                if (scale <= 0.0f && lw > 0 && pw > 0) {
                    scale = (float)pw / (float)lw;
                }
            }
            out->kind = MOSAIC_EVENT_RESIZED;
            out->a = (float)lw;
            out->b = (float)lh;
            out->c = scale > 0.0f ? scale : 1.0f;
            out->u0 = (uint32_t)(pw > 0 ? pw : 1);
            out->u1 = (uint32_t)(ph > 0 ? ph : 1);
            return 1;
        }

        case SDL_EVENT_WINDOW_EXPOSED:
            out->kind = MOSAIC_EVENT_REDRAW_REQUESTED;
            return 1;

        case SDL_EVENT_WINDOW_FOCUS_GAINED:
            out->kind = MOSAIC_EVENT_FOCUS_CHANGED;
            out->u0 = 1;
            return 1;

        case SDL_EVENT_WINDOW_FOCUS_LOST:
            out->kind = MOSAIC_EVENT_FOCUS_CHANGED;
            out->u0 = 0;
            return 1;

        case SDL_EVENT_SYSTEM_THEME_CHANGED:
            out->kind = MOSAIC_EVENT_THEME_CHANGED;
            out->u0 = translate_theme(SDL_GetSystemTheme());
            return 1;

        case SDL_EVENT_MOUSE_MOTION:
            out->kind = MOSAIC_EVENT_POINTER_MOVE;
            out->a = ev->motion.x;
            out->b = ev->motion.y;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_DOWN:
            out->kind = MOSAIC_EVENT_POINTER_DOWN;
            out->a = ev->button.x;
            out->b = ev->button.y;
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_BUTTON_UP:
            out->kind = MOSAIC_EVENT_POINTER_UP;
            out->a = ev->button.x;
            out->b = ev->button.y;
            out->u0 = (uint32_t)ev->button.button;
            return 1;

        case SDL_EVENT_MOUSE_WHEEL:
            out->kind = MOSAIC_EVENT_SCROLL;
            out->a = ev->wheel.x;
            out->b = ev->wheel.y;
            out->c = (float)ev->wheel.integer_x;
            out->d = (float)ev->wheel.integer_y;
            out->u0 = (ev->wheel.integer_x != 0 || ev->wheel.integer_y != 0) ? 1u : 0u;
            return 1;

        case SDL_EVENT_KEY_DOWN:
            out->kind = MOSAIC_EVENT_KEY_DOWN;
            out->u0 = (uint32_t)ev->key.key;
            out->u1 = (uint32_t)ev->key.scancode;
            out->u2 = (uint32_t)ev->key.mod;
            out->u3 = ev->key.repeat ? 1u : 0u;
            return 1;

        case SDL_EVENT_KEY_UP:
            out->kind = MOSAIC_EVENT_KEY_UP;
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
                out->u0 = cp;
                return 1;
            }
            return 0;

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
