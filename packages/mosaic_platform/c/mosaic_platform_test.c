#include "mosaic_platform.h"
#include <SDL3/SDL.h>

/* Regression fixtures. Exercise SDL's actual queue and the dummy driver's
 * unsupported hit tests without relying on a display or synthetic input APIs. */
void mosaic_platform_test_dummy(void) {
    SDL_SetHintWithPriority(SDL_HINT_VIDEO_DRIVER, "dummy", SDL_HINT_OVERRIDE);
}

void mosaic_platform_test_flush(void) {
    SDL_PumpEvents();
    SDL_FlushEvents(SDL_EVENT_FIRST, SDL_EVENT_LAST);
}

int32_t mosaic_platform_test_commit(uint32_t id, const char *text) {
    SDL_Event ev = {0};
    ev.text.type = SDL_EVENT_TEXT_INPUT;
    ev.text.windowID = id;
    ev.text.text = text;
    return SDL_PushEvent(&ev);
}

int32_t mosaic_platform_test_preedit(uint32_t id, const char *text, int32_t start, int32_t length) {
    SDL_Event ev = {0};
    ev.edit.type = SDL_EVENT_TEXT_EDITING;
    ev.edit.windowID = id;
    ev.edit.text = text;
    ev.edit.start = start;
    ev.edit.length = length;
    return SDL_PushEvent(&ev);
}

int32_t mosaic_platform_test_push(uint32_t id, uint32_t kind, uint64_t touch, uint64_t finger) {
    SDL_Event ev = {0};
    ev.window.windowID = id;
    switch (kind) {
        case MOSAIC_EVENT_QUIT: ev.type = id ? SDL_EVENT_WINDOW_CLOSE_REQUESTED : SDL_EVENT_QUIT; break;
        case MOSAIC_EVENT_RESIZED: ev.type = SDL_EVENT_WINDOW_RESIZED; break;
        case MOSAIC_EVENT_POINTER_MOVE: ev.type = SDL_EVENT_MOUSE_MOTION; ev.motion.x = (float)touch; break;
        case MOSAIC_EVENT_TOUCH_DOWN:
        case MOSAIC_EVENT_TOUCH_MOVE:
        case MOSAIC_EVENT_TOUCH_UP:
        case MOSAIC_EVENT_TOUCH_CANCEL:
            ev.type = kind == MOSAIC_EVENT_TOUCH_DOWN ? SDL_EVENT_FINGER_DOWN
                    : kind == MOSAIC_EVENT_TOUCH_MOVE ? SDL_EVENT_FINGER_MOTION
                    : kind == MOSAIC_EVENT_TOUCH_UP ? SDL_EVENT_FINGER_UP : SDL_EVENT_FINGER_CANCELED;
            ev.tfinger.windowID = id;
            ev.tfinger.touchID = touch;
            ev.tfinger.fingerID = finger;
            break;
#if SDL_VERSION_ATLEAST(3, 4, 0)
        case MOSAIC_EVENT_PINCH:
            ev.type = SDL_EVENT_PINCH_BEGIN + (uint32_t)touch;
            ev.pinch.windowID = id;
            ev.pinch.scale = 1.25f;
            break;
#endif
        case MOSAIC_EVENT_SAFE_AREA_CHANGED: ev.type = SDL_EVENT_WINDOW_SAFE_AREA_CHANGED; break;
        default: return 0;
    }
    return SDL_PushEvent(&ev);
}

int32_t mosaic_platform_test_take_error(void) {
    bool failed = *SDL_GetError() != '\0';
    SDL_ClearError();
    return failed;
}
