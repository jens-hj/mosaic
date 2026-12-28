#include "mosaic_hot.h"

#include <dlfcn.h>
#include <sys/stat.h>

uint64_t mosaic_hot_file_mtime_ns(const char *path) {
    if (!path || !path[0]) return 0;
    struct stat st;
    if (stat(path, &st) != 0) return 0;
#if defined(__APPLE__)
    return (uint64_t)st.st_mtimespec.tv_sec * 1000000000ULL + (uint64_t)st.st_mtimespec.tv_nsec;
#else
    return (uint64_t)st.st_mtim.tv_sec * 1000000000ULL + (uint64_t)st.st_mtim.tv_nsec;
#endif
}

uint64_t mosaic_hot_open(const char *dylib_path) {
    if (!dylib_path || !dylib_path[0]) return 0;
    void *h = dlopen(dylib_path, RTLD_NOW | RTLD_LOCAL);
    return (uint64_t)(uintptr_t)h;
}

uint64_t mosaic_hot_sym(uint64_t lib_handle, const char *sym_name) {
    if (lib_handle == 0 || !sym_name || !sym_name[0]) return 0;
    void *sym = dlsym((void *)(uintptr_t)lib_handle, sym_name);
    return (uint64_t)(uintptr_t)sym;
}

void mosaic_hot_close(uint64_t lib_handle) {
    if (lib_handle == 0) return;
    dlclose((void *)(uintptr_t)lib_handle);
}

uint64_t mosaic_hot_call_u64(uint64_t fn_ptr, uint64_t arg) {
    if (fn_ptr == 0) return 0;
    typedef uint64_t (*HotFn)(uint64_t);
    HotFn f = (HotFn)(uintptr_t)fn_ptr;
    return f(arg);
}
