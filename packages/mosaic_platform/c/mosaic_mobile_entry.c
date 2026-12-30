/* Compile only into the mobile host. SDL_main.h supplies Android's exported
 * SDL_main and iOS's main -> SDL_RunApp -> UIApplicationMain. */
#define SDL_MAIN_USE_CALLBACKS 1
#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>
#include <stdint.h>

/* The packagers also include Blood's generated header to check these declarations. */
extern uint64_t mosaic_mobile_init(void);
extern bool mosaic_mobile_event(uint64_t handle, const uint8_t *event);
extern bool mosaic_mobile_iterate(uint64_t handle);
extern void mosaic_mobile_quit(uint64_t handle);
extern int32_t blood_last_trap_code(void);

/* SDL may flush queued events on a notifying thread, even during AppQuit.
 * Only the main thread may translate them, claim a Blood handle or touch the
 * renderer. Keep the queue lock alive past quit and never hold it across FFI. */
typedef struct DeferredEvent {
    SDL_Event event;
    char *text;
    struct DeferredEvent *next;
} DeferredEvent;

static SDL_SpinLock lock;
static DeferredEvent *first, *last;
static bool accepting;
static bool dispatching;

static SDL_AppResult defer_event(const SDL_Event *event) {
    DeferredEvent *item = SDL_calloc(1, sizeof(*item));
    if (!item) return SDL_APP_FAILURE;
    item->event = *event;
    const char **text = NULL;
    if (event->type == SDL_EVENT_TEXT_INPUT) text = &item->event.text.text;
    if (event->type == SDL_EVENT_TEXT_EDITING) text = &item->event.edit.text;
    if (text && *text) {
        item->text = SDL_strdup(*text);
        if (!item->text) {
            SDL_free(item);
            return SDL_APP_FAILURE;
        }
        *text = item->text;
    }
    SDL_LockSpinlock(&lock);
    bool queued = accepting;
    if (queued) {
        if (last) last->next = item;
        else first = item;
        last = item;
    }
    SDL_UnlockSpinlock(&lock);
    if (!queued) {
        SDL_free(item->text);
        SDL_free(item);
    }
    return SDL_APP_CONTINUE;
}

static SDL_AppResult check_result(bool running) {
    int32_t trap = blood_last_trap_code();
    if (!trap) return running ? SDL_APP_CONTINUE : SDL_APP_SUCCESS;
    SDL_LogError(SDL_LOG_CATEGORY_APPLICATION, "Mosaic callback trapped (%d)", trap);
    return SDL_APP_FAILURE;
}

static SDL_AppResult drain(uint64_t handle, bool quitting) {
    SDL_LockSpinlock(&lock);
    if (quitting) accepting = false;
    DeferredEvent *item = first;
    first = last = NULL;
    SDL_UnlockSpinlock(&lock);
    SDL_AppResult result = SDL_APP_CONTINUE;
    while (item) {
        DeferredEvent *next = item->next;
        if (!quitting && result == SDL_APP_CONTINUE)
            result = check_result(mosaic_mobile_event(handle, (const uint8_t *)&item->event));
        SDL_free(item->text);
        SDL_free(item);
        item = next;
    }
    return result;
}

SDL_AppResult SDLCALL SDL_AppInit(void **appstate, int argc, char **argv) {
    (void)argc;
    (void)argv;
    *appstate = NULL;
    uint64_t handle = mosaic_mobile_init();
    if (check_result(handle != 0) != SDL_APP_CONTINUE) return SDL_APP_FAILURE;
    *appstate = (void *)(uintptr_t)handle;
    SDL_LockSpinlock(&lock);
    accepting = true;
    SDL_UnlockSpinlock(&lock);
    return SDL_APP_CONTINUE;
}

SDL_AppResult SDLCALL SDL_AppEvent(void *appstate, SDL_Event *event) {
    if (!SDL_IsMainThread() || dispatching) return defer_event(event);
    dispatching = true;
    uint64_t handle = (uintptr_t)appstate;
    SDL_AppResult result = drain(handle, false);
    if (result == SDL_APP_CONTINUE)
        result = check_result(mosaic_mobile_event(handle, (const uint8_t *)event));
    dispatching = false;
    return result;
}

SDL_AppResult SDLCALL SDL_AppIterate(void *appstate) {
    dispatching = true;
    uint64_t handle = (uintptr_t)appstate;
    SDL_AppResult result = drain(handle, false);
    if (result == SDL_APP_CONTINUE) result = check_result(mosaic_mobile_iterate(handle));
    dispatching = false;
    return result;
}

void SDLCALL SDL_AppQuit(void *appstate, SDL_AppResult result) {
    (void)result;
    dispatching = true;
    drain(0, true);
    if (appstate) {
        mosaic_mobile_quit((uintptr_t)appstate);
        check_result(false);
    }
    dispatching = false;
}
