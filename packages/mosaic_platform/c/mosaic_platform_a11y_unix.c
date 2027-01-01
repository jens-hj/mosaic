#include "mosaic_platform_a11y.h"

#ifdef SDL_PLATFORM_LINUX
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

/* AccessKit's background thread silently exits on a missing session bus.
 * Probe only an existing address, without autolaunching a desktop session. */
static bool session_available(void) {
    const char *address = getenv("DBUS_SESSION_BUS_ADDRESS");
    char fallback[1024];
    if (!address || !*address) {
        const char *dir = getenv("XDG_RUNTIME_DIR");
        if (dir) snprintf(fallback, sizeof(fallback), "unix:path=%s/bus", dir);
        else snprintf(fallback, sizeof(fallback), "unix:path=/run/user/%u/bus", (unsigned)getuid());
        address = fallback;
    }
    /* Let AccessKit resolve escaped paths, multiple addresses and non-file
     * transports. The common Unix path needs no synchronous IPC at startup. */
    const char prefix[] = "unix:path=";
    if (strncmp(address, prefix, sizeof(prefix) - 1) != 0 || strpbrk(address, "%;,"))
        return strchr(address, ':') != NULL;
    struct stat status;
    return stat(address + sizeof(prefix) - 1, &status) == 0 && S_ISSOCK(status.st_mode);
}

static void *attach(SDL_Window *window, void *token) {
    if (!session_available()) {
        static bool warned;
        if (!warned) SDL_Log("Mosaic: session D-Bus unavailable, AT-SPI disabled");
        warned = true;
        return NULL;
    }
    return accesskit_unix_adapter_new(mosaic_a11y_activate, token, mosaic_a11y_action, token,
                                      mosaic_a11y_deactivate, token);
}

static void update(void *native, accesskit_tree_update_factory factory, void *delta) {
    accesskit_unix_adapter_update_if_active(native, factory, delta);
}

static void focus(void *native, bool focused) {
    accesskit_unix_adapter_update_window_focus_state(native, focused);
}

static void bounds(void *native, SDL_Window *window, int w, int h) {
    int x = 0, y = 0, top = 0, left = 0, bottom = 0, right = 0;
    /* Wayland doesn't expose a global window origin. */
    if (strcmp(SDL_GetCurrentVideoDriver(), "x11") == 0) {
        SDL_GetWindowPosition(window, &x, &y);
        SDL_GetWindowBordersSize(window, &top, &left, &bottom, &right);
    }
    double scale = SDL_GetWindowPixelDensity(window);
    double px = x * scale, py = y * scale;
    accesskit_rect inner = {px, py, px + w, py + h};
    accesskit_rect outer = {px - left * scale, py - top * scale,
                            px + w + right * scale, py + h + bottom * scale};
    accesskit_unix_adapter_set_root_window_bounds(native, outer, inner);
}

static void detach(void *native) {
    accesskit_unix_adapter_free(native);
}

const MosaicA11yDriver mosaic_a11y_driver = {attach, update, focus, bounds, detach};
#endif
