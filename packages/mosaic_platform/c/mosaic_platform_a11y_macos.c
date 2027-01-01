#include "mosaic_platform_a11y.h"

#ifdef SDL_PLATFORM_MACOS
static void *attach(SDL_Window *window, void *token) {
    /* Subclass the SDL NSWindow's content NSView. */
    void *nswindow = SDL_GetPointerProperty(SDL_GetWindowProperties(window),
                                            SDL_PROP_WINDOW_COCOA_WINDOW_POINTER, NULL);
    if (nswindow) {
        static bool forwarded;
        if (!forwarded) accesskit_macos_add_focus_forwarder_to_window_class("SDL3Window");
        forwarded = true;
        return accesskit_macos_subclassing_adapter_for_window(
            nswindow, mosaic_a11y_activate, token, mosaic_a11y_action, token);
    }
    return NULL;
}

static void update(void *native, accesskit_tree_update_factory factory, void *delta) {
    struct accesskit_macos_queued_events *events =
        accesskit_macos_subclassing_adapter_update_if_active(native, factory, delta);
    if (events) accesskit_macos_queued_events_raise(events);
}

static void focus(void *native, bool focused) {
    struct accesskit_macos_queued_events *events =
        accesskit_macos_subclassing_adapter_update_view_focus_state(native, focused);
    if (events) accesskit_macos_queued_events_raise(events);
}

static void detach(void *native) {
    accesskit_macos_subclassing_adapter_free(native);
}

const MosaicA11yDriver mosaic_a11y_driver = {attach, update, focus, NULL, detach};
#endif
