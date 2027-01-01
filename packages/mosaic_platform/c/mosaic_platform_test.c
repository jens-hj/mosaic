#include "mosaic_platform.h"
#include "mosaic_platform_a11y.h"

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
        case MOSAIC_EV_APP_SUSPENDED:
            ev.type = touch ? SDL_EVENT_DID_ENTER_BACKGROUND : SDL_EVENT_WILL_ENTER_BACKGROUND;
            break;
        case MOSAIC_EV_APP_RESUMED:
            ev.type = touch ? SDL_EVENT_DID_ENTER_FOREGROUND : SDL_EVENT_WILL_ENTER_FOREGROUND;
            break;
        case MOSAIC_EV_LOW_MEMORY: ev.type = SDL_EVENT_LOW_MEMORY; break;
        default: return 0;
    }
    return SDL_PushEvent(&ev);
}

int32_t mosaic_platform_test_take_error(void) {
    bool failed = *SDL_GetError() != '\0';
    SDL_ClearError();
    return failed;
}

#if MOSAIC_ACCESSKIT
#include <stdlib.h>

int32_t mosaic_platform_test_a11y_snapshot(uint64_t handle, uint64_t id, const char *label);
int SDLCALL mosaic_platform_test_a11y_inject(void *token);

int32_t mosaic_platform_test_a11y_actions(uint64_t handle) {
    SDL_Thread *thread = SDL_CreateThread(mosaic_platform_test_a11y_inject, "a11y-test", (void *)(uintptr_t)handle);
    if (!thread) return 0;
    int status;
    SDL_WaitThread(thread, &status);
    return status == 0;
}

typedef struct Reader {
    void *token;
    SDL_Semaphore *ready;
    SDL_Thread *thread;
} Reader;

static int SDLCALL read_until_detach(void *data) {
    Reader *reader = data;
    Uint64 deadline = SDL_GetTicks() + 5000;
    bool started = false;
    do {
        if (!mosaic_platform_test_a11y_snapshot((uintptr_t)reader->token, 0, NULL)) return started;
        if (!started) SDL_SignalSemaphore(reader->ready);
        started = true;
    } while (SDL_GetTicks() < deadline);
    return 0;
}

uint64_t mosaic_platform_test_a11y_reader(uint64_t handle) {
    Reader *reader = calloc(1, sizeof(*reader));
    if (!reader) return 0;
    reader->token = (void *)(uintptr_t)handle;
    reader->ready = SDL_CreateSemaphore(0);
    if (reader->ready) reader->thread = SDL_CreateThread(read_until_detach, "a11y-reader", reader);
    if (!reader->thread || !SDL_WaitSemaphoreTimeout(reader->ready, 5000)) {
        if (reader->thread) SDL_WaitThread(reader->thread, NULL);
        SDL_DestroySemaphore(reader->ready);
        free(reader);
        return 0;
    }
    return (uintptr_t)reader;
}

int32_t mosaic_platform_test_a11y_join(uint64_t handle) {
    Reader *reader = (Reader *)(uintptr_t)handle;
    int status;
    SDL_WaitThread(reader->thread, &status);
    SDL_DestroySemaphore(reader->ready);
    free(reader);
    return status;
}
#endif

/* Each native Blood test runs in its own process. */
int32_t mosaic_platform_test_native_surface(void) {
    const char *value = SDL_getenv("MOSAIC_TEST_NATIVE_SURFACE");
    return value && SDL_strcmp(value, "1") == 0;
}

/* On Windows, SDL_setenv_unsafe leaves the copy that getenv reads unchanged. */
static void set_env(const char *name, const char *value) {
#ifdef _WIN32
    _putenv_s(name, value);
#else
    SDL_setenv_unsafe(name, value, 1);
#endif
}

void mosaic_platform_test_headless(const char *events) {
    set_env("WAYLAND_DISPLAY", "");
    set_env("DISPLAY", "");
    set_env("MOSAIC_HEADLESS", "1");
    set_env("MOSAIC_HEADLESS_SIZE", "200x100");
    set_env("MOSAIC_HEADLESS_SCALE", "1.5");
    set_env("MOSAIC_MAX_FRAMES", "4");
    set_env("MOSAIC_HEADLESS_EVENTS", events);
}

int32_t mosaic_platform_test_video_initialized(void) {
    return SDL_WasInit(SDL_INIT_VIDEO) != 0;
}
