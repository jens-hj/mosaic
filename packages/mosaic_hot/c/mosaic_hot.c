#include "mosaic_hot.h"

#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static wchar_t *wide_path(const char *path) {
    if (!path || !*path) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (!n) return NULL;
    wchar_t *wide = calloc((size_t)n, sizeof(*wide));
    if (wide && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide, n)) {
        free(wide);
        return NULL;
    }
    return wide;
}

int32_t mosaic_hot_stat(const char *path, MosaicHotFile *out) {
    WIN32_FILE_ATTRIBUTE_DATA data;
    wchar_t *wide = wide_path(path);
    if (!wide) return 0;
    BOOL ok = GetFileAttributesExW(wide, GetFileExInfoStandard, &data);
    free(wide);
    if (!ok || (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return 0;
    FILETIME t = data.ftLastWriteTime;
    uint64_t ticks = ((uint64_t)t.dwHighDateTime << 32) | t.dwLowDateTime;
    out->mtime_ns = (ticks - UINT64_C(116444736000000000)) * 100;
    out->size = ((uint64_t)data.nFileSizeHigh << 32) | data.nFileSizeLow;
    return 1;
}

typedef HMODULE Module;
static Module load(const char *path) {
    wchar_t *wide = wide_path(path);
    Module handle = wide ? LoadLibraryW(wide) : NULL;
    free(wide);
    return handle;
}
static void unload(Module m) { FreeLibrary(m); }
static uintptr_t symbol(Module m, const char *name) { return (uintptr_t)GetProcAddress(m, name); }
#else
#include <dlfcn.h>
#include <sys/stat.h>

int32_t mosaic_hot_stat(const char *path, MosaicHotFile *out) {
    struct stat st;
    if (!path || !*path || stat(path, &st) || !S_ISREG(st.st_mode)) return 0;
#if defined(__APPLE__)
    struct timespec t = st.st_mtimespec;
#else
    struct timespec t = st.st_mtim;
#endif
    out->mtime_ns = (uint64_t)t.tv_sec * 1000000000ULL + (uint64_t)t.tv_nsec;
    out->size = (uint64_t)st.st_size;
    return 1;
}

typedef void *Module;
static Module load(const char *path) { return path && *path ? dlopen(path, RTLD_NOW | RTLD_LOCAL) : NULL; }
static void unload(Module m) { dlclose(m); }
static uintptr_t symbol(Module m, const char *name) { return (uintptr_t)dlsym(m, name); }
#endif

typedef uint64_t (*Metadata)(void);
typedef uint64_t (*Entry)(uint64_t);
typedef int32_t (*TrapCode)(void);
typedef struct {
    Module module;
    Entry entry;
    TrapCode trap;
} Library;

uint64_t mosaic_hot_open(const char *path) {
    Library *lib = calloc(1, sizeof(*lib));
    if (!lib) return 0;
    lib->module = load(path);
    if (!lib->module) {
        free(lib);
        return 0;
    }
    return (uintptr_t)lib;
}

int32_t mosaic_hot_verify(uint64_t library, uint64_t version, uint64_t type_hash) {
    Library *lib = (Library *)(uintptr_t)library;
    Metadata abi = (Metadata)symbol(lib->module, "mosaic_hot_abi_version");
    Metadata hash = (Metadata)symbol(lib->module, "mosaic_hot_type_hash");
    if (!abi || !hash) return 1;
    if (abi() != version) return 2;
    if (hash() != type_hash) return 3;
    lib->entry = (Entry)symbol(lib->module, "mosaic_entry");
    if (!lib->entry) return 1;
    /* Blood cdylibs report trapped calls through thread-local storage. */
    lib->trap = (TrapCode)symbol(lib->module, "blood_last_trap_code");
    return 0;
}

uint64_t mosaic_hot_call_u64(uint64_t library, uint64_t state) {
    Library *lib = (Library *)(uintptr_t)library;
    return lib && lib->entry ? lib->entry(state) : 0;
}

int32_t mosaic_hot_trap(uint64_t library) {
    Library *lib = (Library *)(uintptr_t)library;
    return lib && lib->trap ? lib->trap() : 0;
}

void mosaic_hot_close(uint64_t library) {
    Library *lib = (Library *)(uintptr_t)library;
    if (!lib) return;
    unload(lib->module);
    free(lib);
}
