/* Exercise the actual SDL/Blood boundary with a virtual window on llvmpipe.
 * MOSAIC_MAX_FRAMES=2 makes the second successful present end the app. */
#ifndef SDL_MAIN_NOIMPL
#define SDL_MAIN_NOIMPL
#endif
#define SDL_MAIN_USE_CALLBACKS 1
#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>
#include <assert.h>

static int SDLCALL suspend_app(void *app) {
    SDL_Event event = { .type = SDL_EVENT_WILL_ENTER_BACKGROUND };
    assert(SDL_AppEvent(app, &event) == SDL_APP_CONTINUE);
    return 0;
}

#undef main
int main(void) {
    SDL_SetMainReady();
    assert(SDL_Init(SDL_INIT_EVENTS));
    void *app = NULL;
    assert(SDL_AppInit(&app, 0, NULL) == SDL_APP_CONTINUE && app);
    assert(SDL_AppIterate(app) == SDL_APP_CONTINUE);
    SDL_Event key = { .type = SDL_EVENT_KEY_DOWN };
    key.key.key = SDLK_EQUALS;
    assert(SDL_AppEvent(app, &key) == SDL_APP_CONTINUE);
    SDL_Thread *thread = SDL_CreateThread(suspend_app, "suspend", app);
    assert(thread);
    SDL_WaitThread(thread, NULL);
    assert(SDL_AppIterate(app) == SDL_APP_CONTINUE);
    SDL_Event resume = { .type = SDL_EVENT_DID_ENTER_FOREGROUND };
    assert(SDL_AppEvent(app, &resume) == SDL_APP_CONTINUE);
    assert(SDL_AppIterate(app) == SDL_APP_SUCCESS);
    SDL_AppQuit(app, SDL_APP_SUCCESS);
    assert(!blood_last_trap_code());
    SDL_Quit();
    return 0;
}
