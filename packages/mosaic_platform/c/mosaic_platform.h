#ifndef MOSAIC_PLATFORM_H
#define MOSAIC_PLATFORM_H

#include <stddef.h>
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
    MOSAIC_SURFACE_ANDROID = 5,
    MOSAIC_SURFACE_HEADLESS = 6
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
    MOSAIC_CURSOR_NOT_ALLOWED = 8,
    MOSAIC_CURSOR_RESIZE_NWSE = 9,
    MOSAIC_CURSOR_RESIZE_NESW = 10
} MosaicCursorKind;

typedef enum MosaicResizeEdge {
    MOSAIC_RESIZE_NORTH = 1,
    MOSAIC_RESIZE_SOUTH = 2,
    MOSAIC_RESIZE_WEST = 3,
    MOSAIC_RESIZE_EAST = 4,
    MOSAIC_RESIZE_NORTH_WEST = 5,
    MOSAIC_RESIZE_NORTH_EAST = 6,
    MOSAIC_RESIZE_SOUTH_WEST = 7,
    MOSAIC_RESIZE_SOUTH_EAST = 8
} MosaicResizeEdge;

typedef enum MosaicEventKind {
    MOSAIC_EVENT_NONE = 0,
    /* A nonzero window_id targets one window. Zero requests application quit. */
    MOSAIC_EV_CLOSE_REQUESTED = 1,
    MOSAIC_EVENT_QUIT = MOSAIC_EV_CLOSE_REQUESTED,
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
    MOSAIC_EVENT_TOUCH_UP = 16,
    MOSAIC_EV_POINTER_LEAVE = 17,
    MOSAIC_EVENT_POINTER_LEAVE = MOSAIC_EV_POINTER_LEAVE,
    MOSAIC_EVENT_TOUCH_CANCEL = 18,
    MOSAIC_EVENT_PINCH = 19,
    MOSAIC_EVENT_SAFE_AREA_CHANGED = 20,
    MOSAIC_EVENT_A11Y_ACTION = 21,
    MOSAIC_EV_APP_SUSPENDED = 22,
    MOSAIC_EV_APP_RESUMED = 23,
    MOSAIC_EV_LOW_MEMORY = 24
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

typedef struct MosaicWindowPosition {
    int32_t x;
    int32_t y;
} MosaicWindowPosition;

typedef struct MosaicDragRect {
    float x, y, width, height;
} MosaicDragRect;

/* Text events carry a payload serial in u2. Pinch carries scale in a and
 * phase in u0 (0 begin, 1 update, 2 end). */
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

/* The labels and values (UTF-8 bytes) and child IDs are packed in node order
 * in two parallel buffers. The caller owns all input memory until return. */
typedef struct MosaicA11yNode {
    uint64_t id, label_len, value_len, child_count;
    uint32_t role, flags;
    float x, y, width, height, number, min, max;
} MosaicA11yNode;

typedef struct MosaicA11yAction {
    uint64_t target;
    uint32_t kind;
    char *value; /* SDL_free after delivery */
} MosaicA11yAction;

uint64_t mosaic_platform_a11y_attach(uint64_t win);
int32_t mosaic_platform_a11y_update(uint64_t handle, const MosaicA11yNode *nodes, uint64_t n,
    const uint32_t *removed, uint64_t m, uint64_t focus, uint64_t root, uint32_t full,
    const uint8_t *text, uint64_t text_len, const uint64_t *children, uint64_t child_count);
void mosaic_platform_a11y_set_window_focus(uint64_t handle, int32_t focused);
void mosaic_platform_a11y_set_bounds(uint64_t handle);
int32_t mosaic_platform_a11y_next_action(uint64_t handle, MosaicA11yAction *out);
void mosaic_platform_a11y_detach(uint64_t handle);
void mosaic_platform_a11y_init(void);
uint32_t mosaic_platform_a11y_event_type(void);

/* Window creation flags. */
#define MOSAIC_WINDOW_RESIZABLE   (1u << 0)
#define MOSAIC_WINDOW_TRANSPARENT (1u << 1)
#define MOSAIC_WINDOW_BORDERLESS  (1u << 2)

int32_t mosaic_platform_is_headless(void);
int32_t mosaic_platform_open_url(const char *url);
void mosaic_platform_log_message(const char *message);
int32_t mosaic_platform_is_mobile(void);
int32_t mosaic_platform_headless_inspect(void);
int32_t mosaic_window_headless_event(uint64_t win, const char *directive);
/* Advance the script after a successful frame. Return -1 to stop, 1 to request a redraw, 0 to idle. */
int32_t mosaic_window_frame_presented(uint64_t win, uint64_t count);
/* Windows keeps a new window hidden until mosaic_window_show, because its accessibility adapter
 * must attach before the window is visible. Elsewhere the window is visible at once. */
uint64_t mosaic_window_create(const char *title, int32_t width, int32_t height, uint32_t flags);
void mosaic_window_show(uint64_t win);
/* Both close and destroy consume the handle. Call exactly one of them. */
void mosaic_window_close(uint64_t win);
void mosaic_window_destroy(uint64_t win);
uint32_t mosaic_window_id(uint64_t win);
void mosaic_window_focus(uint64_t win);
void mosaic_window_position(uint64_t win, MosaicWindowPosition *out);
void mosaic_window_set_position(uint64_t win, int32_t x, int32_t y);
void mosaic_window_set_title(uint64_t win, const char *title);
void mosaic_window_set_text_input(uint64_t win, int32_t enabled);
void mosaic_window_set_text_input_area(uint64_t win, int32_t x, int32_t y, int32_t w, int32_t h, int32_t cursor);
void mosaic_window_set_cursor(uint64_t win, uint32_t cursor_kind);
int32_t mosaic_window_set_csd_resize_border(uint64_t win, int32_t border_px);
int32_t mosaic_window_set_drag_regions(uint64_t win, const MosaicDragRect *drag, uint64_t n,
                                       const MosaicDragRect *exclude, uint64_t m);
void mosaic_window_set_min_size(uint64_t win, int32_t min_w, int32_t min_h);
void mosaic_window_minimize(uint64_t win);
void mosaic_window_toggle_maximize(uint64_t win);
int32_t mosaic_window_surface(uint64_t win, MosaicSurfaceHandle *out);
void mosaic_window_metrics(uint64_t win, MosaicWindowMetrics *out);

void mosaic_clipboard_set(const char *utf8);
uint32_t mosaic_clipboard_get(uint8_t *buf, uint32_t cap);

/* Text from the last 256 delivered text events. Returns UINT64_MAX for an
 * invalid or expired serial, otherwise byte length (zero is a valid preedit). */
uint64_t mosaic_platform_event_text(uint32_t payload, uint8_t *buf, uint64_t cap);

/* Borrowed SDL event. Only call on the SDL main thread. */
int32_t mosaic_platform_host_event(const uint8_t *event, MosaicEvent *out);

/* UI thread only. Initialize *quit_seen to zero and keep it per consumer. */
int32_t mosaic_platform_poll_event_for(const uint32_t *ids, uint64_t n, uint64_t *quit_seen, MosaicEvent *out);
int32_t mosaic_platform_wait_event_for(const uint32_t *ids, uint64_t n, uint64_t *quit_seen,
                                       int32_t timeout_ms, MosaicEvent *out);
uint64_t mosaic_platform_now_ns(void);

#ifdef __cplusplus
}
#endif

#endif /* MOSAIC_PLATFORM_H */
