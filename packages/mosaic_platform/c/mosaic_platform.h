#ifndef MOSAIC_PLATFORM_H
#define MOSAIC_PLATFORM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum MosaicSurfaceKind {
    MOSAIC_SURFACE_NONE = 0,
    MOSAIC_SURFACE_WAYLAND = 1,
    MOSAIC_SURFACE_XLIB = 2,
    MOSAIC_SURFACE_METAL = 3,
    MOSAIC_SURFACE_WIN32 = 4,
    MOSAIC_SURFACE_ANDROID = 5
} MosaicSurfaceKind;

typedef enum MosaicSystemTheme {
    MOSAIC_THEME_UNKNOWN = 0,
    MOSAIC_THEME_LIGHT = 1,
    MOSAIC_THEME_DARK = 2
} MosaicSystemTheme;

typedef enum MosaicCursorKind {
    MOSAIC_CURSOR_DEFAULT = 0,
    MOSAIC_CURSOR_POINTER = 1,
    MOSAIC_CURSOR_TEXT = 2,
    MOSAIC_CURSOR_GRAB = 3,
    MOSAIC_CURSOR_GRABBING = 4,
    MOSAIC_CURSOR_RESIZE_EW = 5,
    MOSAIC_CURSOR_RESIZE_NS = 6,
    MOSAIC_CURSOR_CROSSHAIR = 7,
    MOSAIC_CURSOR_NOT_ALLOWED = 8
} MosaicCursorKind;

typedef enum MosaicEventKind {
    MOSAIC_EVENT_NONE = 0,
    MOSAIC_EVENT_QUIT = 1,
    MOSAIC_EVENT_RESIZED = 2,
    MOSAIC_EVENT_POINTER_MOVE = 3,
    MOSAIC_EVENT_POINTER_DOWN = 4,
    MOSAIC_EVENT_POINTER_UP = 5,
    MOSAIC_EVENT_SCROLL = 6,
    MOSAIC_EVENT_KEY_DOWN = 7,
    MOSAIC_EVENT_KEY_UP = 8,
    MOSAIC_EVENT_THEME_CHANGED = 9,
    MOSAIC_EVENT_FOCUS_CHANGED = 10,
    MOSAIC_EVENT_REDRAW_REQUESTED = 11,
    MOSAIC_EVENT_TEXT_CHAR = 12,
    MOSAIC_EVENT_TEXT_EDITING = 13,
    MOSAIC_EVENT_TOUCH_DOWN = 14,
    MOSAIC_EVENT_TOUCH_MOVE = 15,
    MOSAIC_EVENT_TOUCH_UP = 16
} MosaicEventKind;

typedef struct MosaicSurfaceHandle {
    uint32_t kind;
    uint32_t _pad;
    uint64_t handle_a;
    uint64_t handle_b;
} MosaicSurfaceHandle;

typedef struct MosaicWindowMetrics {
    float logical_width;
    float logical_height;
    uint32_t physical_width;
    uint32_t physical_height;
    float scale;
    float safe_top;
    float safe_right;
    float safe_bottom;
    float safe_left;
    uint32_t theme;
} MosaicWindowMetrics;

typedef struct MosaicEvent {
    uint32_t kind;
    uint32_t window_id;
    uint32_t u0;
    uint32_t u1;
    uint32_t u2;
    uint32_t u3;
    float a;
    float b;
    float c;
    float d;
} MosaicEvent;

/* Window creation flags. */
#define MOSAIC_WINDOW_RESIZABLE   (1u << 0)
#define MOSAIC_WINDOW_TRANSPARENT (1u << 1)
#define MOSAIC_WINDOW_BORDERLESS  (1u << 2)

uint64_t mosaic_window_create(const char *title, int32_t width, int32_t height, uint32_t flags);
void mosaic_window_destroy(uint64_t win);
uint32_t mosaic_window_id(uint64_t win);
void mosaic_window_set_title(uint64_t win, const char *title);
void mosaic_window_set_text_input(uint64_t win, int32_t enabled);
void mosaic_window_set_text_input_area(uint64_t win, int32_t x, int32_t y, int32_t w, int32_t h, int32_t cursor);
void mosaic_window_set_cursor(uint64_t win, uint32_t cursor_kind);
void mosaic_window_minimize(uint64_t win);
void mosaic_window_toggle_maximize(uint64_t win);
int32_t mosaic_window_surface(uint64_t win, MosaicSurfaceHandle *out);
void mosaic_window_metrics(uint64_t win, MosaicWindowMetrics *out);

void mosaic_clipboard_set(const char *utf8);
uint32_t mosaic_clipboard_get(uint8_t *buf, uint32_t cap);
uint32_t mosaic_platform_last_preedit(uint8_t *buf, uint32_t cap);

int32_t mosaic_platform_poll_event(MosaicEvent *out);
int32_t mosaic_platform_wait_event(int32_t timeout_ms, MosaicEvent *out);
uint64_t mosaic_platform_now_ns(void);

#ifdef __cplusplus
}
#endif

#endif /* MOSAIC_PLATFORM_H */
