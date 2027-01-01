#include "mosaic_platform_a11y.h"

#ifdef SDL_PLATFORM_ANDROID
static void *attach(SDL_Window *window, void *token) {
    /* The injecting adapter calls View.getAccessibilityDelegate (API 29).
     * SDL's Java thread runs SDL_main with the application class loader.
     * mSurface is the View, unlike the replaceable ANativeWindow it owns. */
    if (SDL_GetAndroidSDKVersion() < 29) return NULL;
    JNIEnv *env = SDL_GetAndroidJNIEnv();
    if (!env) return NULL;
    jclass activity = (*env)->FindClass(env, "org/libsdl/app/SDLActivity");
    jfieldID field = activity ? (*env)->GetStaticFieldID(
        env, activity, "mSurface", "Lorg/libsdl/app/SDLSurface;") : NULL;
    jobject view = field ? (*env)->GetStaticObjectField(env, activity, field) : NULL;
    void *adapter = view ? accesskit_android_injecting_adapter_new(
        env, view, mosaic_a11y_activate, token, mosaic_a11y_action, token) : NULL;
    if ((*env)->ExceptionCheck(env)) {
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
    }
    if (view) (*env)->DeleteLocalRef(env, view);
    if (activity) (*env)->DeleteLocalRef(env, activity);
    if (!adapter) SDL_LogError(SDL_LOG_CATEGORY_APPLICATION, "Mosaic: Android AccessKit attach failed");
    return adapter;
}

static void update(void *native, accesskit_tree_update_factory factory, void *delta) {
    accesskit_android_injecting_adapter_update_if_active(native, factory, delta);
}

static void detach(void *native) {
    accesskit_android_injecting_adapter_free(native);
}

const MosaicA11yDriver mosaic_a11y_driver = {attach, update, NULL, NULL, detach};
#endif
