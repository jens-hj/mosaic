#include "mosaic_platform.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

static Uint32 wake_event;

void mosaic_platform_a11y_init(void) {
    wake_event = SDL_RegisterEvents(1);
}

uint32_t mosaic_platform_a11y_event_type(void) {
    return wake_event;
}

#if defined(SDL_PLATFORM_LINUX) || defined(SDL_PLATFORM_MACOS)
#include <accesskit.h>
#include <pthread.h>
#include <stdio.h>
#if defined(SDL_PLATFORM_LINUX)
#include <sys/stat.h>
#include <unistd.h>
#endif

/* See A11yNode in accessibility.blood. Slot zero is a valid widget index, but
 * generation zero is reserved. Node ID 0 is the stable native window. */
enum {
    DISABLED = 1, SELECTED = 2, TOGGLED = 4, ON = 8, EXPANDABLE = 16, EXPANDED = 32,
    NUMBER = 64, MINIMUM = 128, MAXIMUM = 256, PASSWORD = 512,
    CLICK = 1024, FOCUS = 2048, SET_VALUE = 4096, ADJUST = 8192
};

static const accesskit_role roles[] = {
    ACCESSKIT_ROLE_GENERIC_CONTAINER, ACCESSKIT_ROLE_WINDOW, ACCESSKIT_ROLE_GROUP,
    ACCESSKIT_ROLE_BUTTON, ACCESSKIT_ROLE_LABEL, ACCESSKIT_ROLE_TEXT_INPUT,
    ACCESSKIT_ROLE_CHECK_BOX, ACCESSKIT_ROLE_RADIO_BUTTON, ACCESSKIT_ROLE_SLIDER,
    ACCESSKIT_ROLE_SWITCH, ACCESSKIT_ROLE_LIST, ACCESSKIT_ROLE_LIST_ITEM,
    ACCESSKIT_ROLE_TAB, ACCESSKIT_ROLE_DIALOG, ACCESSKIT_ROLE_IMAGE, ACCESSKIT_ROLE_COLOR_WELL
};

typedef struct StoredNode {
    MosaicA11yNode node;
    uint64_t children[]; /* followed by label and value */
} StoredNode;

typedef struct Request {
    MosaicA11yAction action;
    struct Request *next;
} Request;

typedef struct Adapter {
    uintptr_t token;
    SDL_WindowID window_id;
    char *title;
    int width, height;
    StoredNode **slots;
    size_t capacity;
    uint64_t root, focus;
    Request *head, *tail;
    struct Adapter *next;
#if defined(ACCESSKIT_MACOS)
    struct accesskit_macos_subclassing_adapter *native;
#else
    struct accesskit_unix_adapter *native;
#endif
} Adapter;

/* Unix adapter destruction posts an asynchronous RemoveAdapter. Never pass a
 * pointer to window storage as userdata. Retire the token under this lock
 * before freeing the adapter or shutting down SDL. The UI thread alone calls
 * native adapter methods, always OUTSIDE the lock (AccessKit has its own lock). */
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static Adapter *adapters;
static uintptr_t next_token;

static Adapter *lookup(uintptr_t token) {
    for (Adapter *a = adapters; a; a = a->next)
        if (a->token == token) return a;
    return NULL;
}

static struct accesskit_node *make_node(const StoredNode *stored) {
    const MosaicA11yNode *n = &stored->node;
    const char *label = (const char *)(stored->children + n->child_count);
    uint32_t f = n->flags;
    accesskit_role role = f & PASSWORD ? ACCESSKIT_ROLE_PASSWORD_INPUT : roles[n->role];
    struct accesskit_node *node = accesskit_node_new(role);
    if (n->child_count) accesskit_node_set_children(node, n->child_count, stored->children);
    /* AccessKit takes the accessible name of a static label from its value. */
    if (role == ACCESSKIT_ROLE_LABEL) {
        accesskit_node_set_value_with_length(node, label, n->label_len);
    } else {
        if (n->label_len) accesskit_node_set_label_with_length(node, label, n->label_len);
        if (n->value_len || (f & SET_VALUE && n->role == 5))
            accesskit_node_set_value_with_length(node, label + n->label_len, n->value_len);
    }
    accesskit_node_set_bounds(node, (accesskit_rect){n->x, n->y, n->x + n->width, n->y + n->height});
    if (f & NUMBER) accesskit_node_set_numeric_value(node, n->number);
    if (f & MINIMUM) accesskit_node_set_min_numeric_value(node, n->min);
    if (f & MAXIMUM) accesskit_node_set_max_numeric_value(node, n->max);
    if (f & TOGGLED) accesskit_node_set_toggled(node, f & ON ? ACCESSKIT_TOGGLED_TRUE : ACCESSKIT_TOGGLED_FALSE);
    if (f & EXPANDABLE) accesskit_node_set_expanded(node, f & EXPANDED);
    if ((f & SELECTED) || role == ACCESSKIT_ROLE_RADIO_BUTTON || role == ACCESSKIT_ROLE_TAB)
        accesskit_node_set_selected(node, f & SELECTED);
    if (f & DISABLED) {
        accesskit_node_set_disabled(node);
    } else {
        accesskit_node_add_action(node, ACCESSKIT_ACTION_SCROLL_INTO_VIEW);
        if (f & CLICK) accesskit_node_add_action(node, ACCESSKIT_ACTION_CLICK);
        if (f & FOCUS) accesskit_node_add_action(node, ACCESSKIT_ACTION_FOCUS);
        if (f & SET_VALUE) accesskit_node_add_action(node, ACCESSKIT_ACTION_SET_VALUE);
        if (f & ADJUST) {
            accesskit_node_add_action(node, ACCESSKIT_ACTION_INCREMENT);
            accesskit_node_add_action(node, ACCESSKIT_ACTION_DECREMENT);
        }
    }
    return node;
}

static void push_window(struct accesskit_tree_update *update, const Adapter *a) {
    struct accesskit_node *window = accesskit_node_new(ACCESSKIT_ROLE_WINDOW);
    if (a->title) accesskit_node_set_label(window, a->title);
    accesskit_node_set_bounds(window, (accesskit_rect){0, 0, a->width, a->height});
    if (a->root) accesskit_node_push_child(window, a->root);
    accesskit_tree_update_push_node(update, 0, window);
}

static bool wake_ui(const Adapter *a, int code) {
    SDL_Event event = {0};
    event.user.type = wake_event;
    event.user.windowID = a->window_id;
    event.user.data1 = (void *)a->token;
    event.user.code = code;
    return SDL_PushEvent(&event);
}

/* Activation always returns a complete tree, even before the first present. */
static struct accesskit_tree_update *snapshot(void *userdata, bool wake) {
    pthread_mutex_lock(&lock);
    Adapter *a = lookup((uintptr_t)userdata);
    if (!a) {
        pthread_mutex_unlock(&lock);
        return NULL;
    }
    struct accesskit_tree_update *update = accesskit_tree_update_with_focus(a->focus);
    struct accesskit_tree_info *tree = accesskit_tree_info_new(0);
    accesskit_tree_info_set_toolkit_name(tree, "Mosaic");
    accesskit_tree_update_set_tree_info(update, tree);
    push_window(update, a);
    for (size_t i = 0; i < a->capacity; i++) {
        const StoredNode *stored = a->slots[i];
        if (stored) accesskit_tree_update_push_node(update, stored->node.id, make_node(stored));
    }
    if (wake) wake_ui(a, 0);
    pthread_mutex_unlock(&lock);
    return update;
}

static struct accesskit_tree_update *activate(void *userdata) {
    return snapshot(userdata, true);
}

#if !defined(ACCESSKIT_MACOS)
static void deactivate(void *userdata) {
    pthread_mutex_lock(&lock);
    Adapter *a = lookup((uintptr_t)userdata);
    if (a) wake_ui(a, 0);
    pthread_mutex_unlock(&lock);
}
#endif

static void enqueue_action(uintptr_t token, const accesskit_action_request *request) {
    MosaicA11yAction action = { .target = request->target_node };
    char number[32];
    const char *value = NULL;
    switch (request->action) {
        case ACCESSKIT_ACTION_CLICK: action.kind = 1; break;
        case ACCESSKIT_ACTION_FOCUS: action.kind = 2; break;
        case ACCESSKIT_ACTION_SET_VALUE: {
            if (!request->data.has_value) return;
            const accesskit_action_data *data = &request->data.value;
            if (data->tag == ACCESSKIT_ACTION_DATA_VALUE) {
                value = data->value;
            } else if (data->tag == ACCESSKIT_ACTION_DATA_NUMERIC_VALUE) {
                snprintf(number, sizeof(number), "%.17g", data->numeric_value);
                value = number;
            }
            if (!value) return;
            action.kind = 3;
            break;
        }
        case ACCESSKIT_ACTION_INCREMENT: action.kind = 4; break;
        case ACCESSKIT_ACTION_DECREMENT: action.kind = 5; break;
        case ACCESSKIT_ACTION_SCROLL_INTO_VIEW: action.kind = 6; break;
        default: return;
    }
    pthread_mutex_lock(&lock);
    Adapter *a = lookup(token);
    Request *item = a ? malloc(sizeof(*item)) : NULL;
    if (item) {
        if (value) action.value = SDL_strdup(value);
        if ((!value || action.value) && wake_ui(a, 1)) {
            *item = (Request){ .action = action };
            if (a->tail) a->tail->next = item;
            else a->head = item;
            a->tail = item;
            pthread_mutex_unlock(&lock);
            return;
        }
        SDL_free(action.value);
        free(item);
    }
    pthread_mutex_unlock(&lock);
}

static void on_action(accesskit_action_request *request, void *userdata) {
    enqueue_action((uintptr_t)userdata, request);
    accesskit_action_request_free(request);
}

int32_t mosaic_platform_a11y_next_action(uint64_t handle, MosaicA11yAction *out) {
    pthread_mutex_lock(&lock);
    Adapter *a = lookup(handle);
    Request *item = a ? a->head : NULL;
    if (item) {
        a->head = item->next;
        if (!a->head) a->tail = NULL;
        *out = item->action;
    }
    pthread_mutex_unlock(&lock);
    if (!item) return 0;
    free(item);
    return 1;
}

/* The update factory runs synchronously on the UI thread. Only activation
 * reads these slots concurrently. Removals are implicit in changed child lists. */
typedef struct Delta {
    const Adapter *adapter;
    const MosaicA11yNode *nodes;
    size_t count;
} Delta;

static struct accesskit_tree_update *make_delta(void *userdata) {
    const Delta *d = userdata;
    const Adapter *a = d->adapter;
    struct accesskit_tree_update *update = accesskit_tree_update_with_focus(a->focus);
    push_window(update, a);
    for (size_t i = 0; i < d->count; i++) {
        uint64_t id = d->nodes[i].id;
        accesskit_tree_update_push_node(update, id, make_node(a->slots[(uint32_t)id]));
    }
    return update;
}

static void clear_nodes(Adapter *a) {
    for (size_t i = 0; i < a->capacity; i++) free(a->slots[i]);
    free(a->slots);
    a->slots = NULL;
    a->capacity = 0;
}

static void remove_slot(Adapter *a, uint32_t index) {
    if (index >= a->capacity) return;
    free(a->slots[index]);
    a->slots[index] = NULL;
}

int32_t mosaic_platform_a11y_update(uint64_t handle, const MosaicA11yNode *nodes, uint64_t n,
    const uint32_t *removed, uint64_t m, uint64_t focus, uint64_t root, uint32_t full,
    const uint8_t *text, uint64_t text_len, const uint64_t *children, uint64_t child_count) {
    Adapter *a = lookup(handle);
    if (!a) return 0;

    /* Stage the complete diff before replacing any retained node. An allocation
     * failure must leave activation with a coherent tree. */
    StoredNode **staged = n ? calloc(n, sizeof(*staged)) : NULL;
    if (n && !staged) return 0;
    size_t capacity = a->capacity;
    for (size_t i = 0; i < n; i++) {
        const MosaicA11yNode *node = &nodes[i];
        size_t index = (uint32_t)node->id;
        if (!node->id || node->role >= SDL_arraysize(roles) ||
            node->label_len > text_len || node->value_len > text_len - node->label_len ||
            node->child_count > child_count) goto fail;
        size_t bytes = node->label_len + node->value_len;
        if (bytes > SIZE_MAX - sizeof(StoredNode) ||
            node->child_count > (SIZE_MAX - sizeof(StoredNode) - bytes) / sizeof(uint64_t)) goto fail;
        size_t ids = node->child_count * sizeof(uint64_t);
        StoredNode *s = staged[i] = malloc(sizeof(*s) + ids + bytes);
        if (!s) goto fail;
        s->node = *node;
        if (ids) {
            memcpy(s->children, children, ids);
            children += node->child_count;
            child_count -= node->child_count;
        }
        if (bytes) {
            memcpy(s->children + node->child_count, text, bytes);
            text += bytes;
            text_len -= bytes;
        }
        if (index >= capacity) capacity = index + 1;
    }
    if (text_len || child_count) goto fail;
    pthread_mutex_lock(&lock);
    if (capacity > a->capacity) {
        StoredNode **slots = calloc(capacity, sizeof(*slots));
        if (!slots) {
            pthread_mutex_unlock(&lock);
            goto fail;
        }
        if (a->capacity) memcpy(slots, a->slots, a->capacity * sizeof(*slots));
        free(a->slots);
        a->slots = slots;
        a->capacity = capacity;
    }
    if (full) {
        for (size_t i = 0; i < a->capacity; i++) remove_slot(a, i);
    }
    for (size_t i = 0; i < m; i++) remove_slot(a, removed[i]);
    for (size_t i = 0; i < n; i++) {
        uint32_t index = (uint32_t)nodes[i].id;
        remove_slot(a, index);
        a->slots[index] = staged[i];
    }
    a->root = root;
    a->focus = focus;
    pthread_mutex_unlock(&lock);
    free(staged);

    if (a->native) {
        Delta delta = {a, nodes, n};
#if defined(ACCESSKIT_MACOS)
        struct accesskit_macos_queued_events *events =
            accesskit_macos_subclassing_adapter_update_if_active(a->native, make_delta, &delta);
        if (events) accesskit_macos_queued_events_raise(events);
#else
        accesskit_unix_adapter_update_if_active(a->native, make_delta, &delta);
#endif
    }
    return 1;

fail:
    for (size_t i = 0; i < n; i++) free(staged[i]);
    free(staged);
    return 0;
}

void mosaic_platform_a11y_set_window_focus(uint64_t handle, int32_t focused) {
    Adapter *a = lookup(handle);
    if (!a || !a->native) return;
#if defined(ACCESSKIT_MACOS)
    struct accesskit_macos_queued_events *events =
        accesskit_macos_subclassing_adapter_update_view_focus_state(a->native, focused != 0);
    if (events) accesskit_macos_queued_events_raise(events);
#else
    accesskit_unix_adapter_update_window_focus_state(a->native, focused != 0);
#endif
}

void mosaic_platform_a11y_set_bounds(uint64_t handle) {
    Adapter *a = lookup(handle);
    if (!a) return;
    SDL_Window *window = SDL_GetWindowFromID(a->window_id);
    int w, h;
    if (!window || !SDL_GetWindowSizeInPixels(window, &w, &h)) return;
    pthread_mutex_lock(&lock);
    a->width = w;
    a->height = h;
    pthread_mutex_unlock(&lock);
#if !defined(ACCESSKIT_MACOS)
    if (a->native) {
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
        accesskit_unix_adapter_set_root_window_bounds(a->native, outer, inner);
    }
#endif
}

#if !defined(ACCESSKIT_MACOS)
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
#endif

uint64_t mosaic_platform_a11y_attach(uint64_t win) {
    if (mosaic_platform_is_headless()) return 0;
    SDL_Window *window = SDL_GetWindowFromID(mosaic_window_id(win));
    if (!window || !wake_event) return 0;
    bool dummy = strcmp(SDL_GetCurrentVideoDriver(), "dummy") == 0;
#if !defined(ACCESSKIT_MACOS)
    if (!dummy && !session_available()) {
        static bool warned;
        if (!warned) SDL_Log("Mosaic: session D-Bus unavailable, AT-SPI disabled");
        warned = true;
        return 0;
    }
#endif
    Adapter *a = calloc(1, sizeof(*a));
    if (!a) return 0;
    a->window_id = SDL_GetWindowID(window);
    a->title = SDL_strdup(SDL_GetWindowTitle(window));
    a->token = ++next_token;
    pthread_mutex_lock(&lock);
    a->next = adapters;
    adapters = a;
    pthread_mutex_unlock(&lock);
    if (!dummy) {
        void *token = (void *)a->token;
#if defined(ACCESSKIT_MACOS)
        /* Subclass the SDL NSWindow's content NSView. */
        void *nswindow = SDL_GetPointerProperty(SDL_GetWindowProperties(window),
                                                SDL_PROP_WINDOW_COCOA_WINDOW_POINTER, NULL);
        if (nswindow) {
            static bool forwarded;
            if (!forwarded) accesskit_macos_add_focus_forwarder_to_window_class("SDL3Window");
            forwarded = true;
            a->native = accesskit_macos_subclassing_adapter_for_window(
                nswindow, activate, token, on_action, token);
        }
#else
        a->native = accesskit_unix_adapter_new(activate, token, on_action, token, deactivate, token);
#endif
        if (!a->native) {
            mosaic_platform_a11y_detach(a->token);
            return 0;
        }
    }
    mosaic_platform_a11y_set_bounds(a->token);
    mosaic_platform_a11y_set_window_focus(a->token, SDL_GetKeyboardFocus() == window);
    return a->token;
}

void mosaic_platform_a11y_detach(uint64_t handle) {
    if (!handle) return;
    pthread_mutex_lock(&lock);
    Adapter **link = &adapters;
    while (*link && (*link)->token != handle) link = &(*link)->next;
    Adapter *a = *link;
    if (a) *link = a->next;
    pthread_mutex_unlock(&lock);
    if (!a) return;
    if (a->native) {
#if defined(ACCESSKIT_MACOS)
        accesskit_macos_subclassing_adapter_free(a->native);
#else
        accesskit_unix_adapter_free(a->native);
#endif
    }
    while (a->head) {
        Request *item = a->head;
        a->head = item->next;
        SDL_free(item->action.value);
        free(item);
    }
    clear_nodes(a);
    SDL_free(a->title);
    free(a);
}

/* Dummy-driver fixtures exercise the actual conversion and callbacks without
 * registering a test application on the user's accessibility bus. */
int32_t mosaic_platform_test_a11y_snapshot(uint64_t handle, uint64_t id, const char *label) {
    struct accesskit_tree_update *update = snapshot((void *)(uintptr_t)handle, false);
    if (!update) return 0;
    if (!label) {
        accesskit_tree_update_free(update);
        return 1;
    }
    char *debug = accesskit_tree_update_debug(update);
    bool found = debug && strstr(debug, label);
    accesskit_string_free(debug);
    accesskit_tree_update_free(update);
    Adapter *a = lookup(handle);
    uint32_t index = (uint32_t)id;
    return found && (!id || (index < a->capacity && a->slots[index] && a->slots[index]->node.id == id));
}

int SDLCALL mosaic_platform_test_a11y_inject(void *token) {
    accesskit_action_request req = {.action = ACCESSKIT_ACTION_CLICK, .target_node = (UINT64_C(7) << 32) | 42};
    enqueue_action((uintptr_t)token, &req);
    char text[] = "新しい値";
    req.action = ACCESSKIT_ACTION_SET_VALUE;
    req.data.has_value = true;
    req.data.value.tag = ACCESSKIT_ACTION_DATA_VALUE;
    req.data.value.value = text;
    enqueue_action((uintptr_t)token, &req);
    memset(text, 0, sizeof(text));
    return 0;
}

#else
/* The desktop adapters do not apply on mobile or Windows. */
uint64_t mosaic_platform_a11y_attach(uint64_t win) { return 0; }
void mosaic_platform_a11y_set_bounds(uint64_t handle) {}
void mosaic_platform_a11y_set_window_focus(uint64_t handle, int32_t focused) {}
void mosaic_platform_a11y_detach(uint64_t handle) {}
int32_t mosaic_platform_a11y_next_action(uint64_t handle, MosaicA11yAction *out) { return 0; }
int32_t mosaic_platform_a11y_update(uint64_t handle, const MosaicA11yNode *nodes, uint64_t n,
    const uint32_t *removed, uint64_t m, uint64_t focus, uint64_t root, uint32_t full,
    const uint8_t *text, uint64_t text_len, const uint64_t *children, uint64_t child_count) { return 0; }
#endif
