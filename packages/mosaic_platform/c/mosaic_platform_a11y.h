#ifndef MOSAIC_PLATFORM_A11Y_H
#define MOSAIC_PLATFORM_A11Y_H

#include <SDL3/SDL.h>

/* SDL's dummy driver exercises the shared tree without a window-system adapter. */
#if defined(SDL_PLATFORM_LINUX) || defined(SDL_PLATFORM_MACOS) || defined(SDL_PLATFORM_WINDOWS) || defined(SDL_PLATFORM_ANDROID) || defined(SDL_PLATFORM_IOS)
#define MOSAIC_ACCESSKIT 1
#include <accesskit.h>

/* Only the UI thread owns native handles. Drivers pass the opaque token,
 * never an SDL window or adapter pointer, to the callbacks below. */
struct accesskit_tree_update *mosaic_a11y_activate(void *token);
void mosaic_a11y_deactivate(void *token);
void mosaic_a11y_action(accesskit_action_request *request, void *token);

/* focus and bounds are NULL where the adapter follows the window itself. */
typedef struct MosaicA11yDriver {
    void *(*attach)(SDL_Window *window, void *token);
    void (*update)(void *native, accesskit_tree_update_factory factory, void *delta);
    void (*focus)(void *native, bool focused);
    void (*bounds)(void *native, SDL_Window *window, int width, int height);
    void (*detach)(void *native);
} MosaicA11yDriver;

extern const MosaicA11yDriver mosaic_a11y_driver;
#ifdef SDL_PLATFORM_IOS
struct MosaicA11yNode;
void mosaic_a11y_ios_input(void *native, const struct MosaicA11yNode *node, const char *value, bool secure);
#endif
#else
#define MOSAIC_ACCESSKIT 0
#endif
#endif
