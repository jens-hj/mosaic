#include "mosaic_platform_a11y.h"

#ifdef SDL_PLATFORM_WINDOWS
#include <delayimp.h>

/* AccessKit answers WM_GETOBJECT and follows WM_SETFOCUS and WM_KILLFOCUS by subclassing the HWND.
 * It panics on a visible window, which mosaic_window_create avoids until mosaic_window_show. */
static void *attach(SDL_Window *window, void *token) {
    HWND hwnd = SDL_GetPointerProperty(SDL_GetWindowProperties(window),
                                       SDL_PROP_WINDOW_WIN32_HWND_POINTER, NULL);
    if (!hwnd || IsWindowVisible(hwnd) || FAILED(__HrLoadAllImportsForDll("accesskit.dll"))) return NULL;
    return accesskit_windows_subclassing_adapter_new(hwnd, mosaic_a11y_activate, token, mosaic_a11y_action, token);
}

static void update(void *native, accesskit_tree_update_factory factory, void *delta) {
    struct accesskit_windows_queued_events *events =
        accesskit_windows_subclassing_adapter_update_if_active(native, factory, delta);
    if (events) accesskit_windows_queued_events_raise(events);
}

static void detach(void *native) {
    accesskit_windows_subclassing_adapter_free(native);
}

const MosaicA11yDriver mosaic_a11y_driver = {attach, update, NULL, NULL, detach};
#endif
