#ifndef MOSAIC_HOT_H
#define MOSAIC_HOT_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Returns file mtime in nanoseconds since epoch, or 0 if the path does not exist. */
uint64_t mosaic_hot_file_mtime_ns(const char *path);

/* Opens a dynamic library (`RTLD_NOW | RTLD_LOCAL`), returning an opaque handle or 0. */
uint64_t mosaic_hot_open(const char *dylib_path);

/* Resolves a symbol address inside an opened dynamic library, or 0 if missing. */
uint64_t mosaic_hot_sym(uint64_t lib_handle, const char *sym_name);

/* Unloads an opened dynamic library. */
void mosaic_hot_close(uint64_t lib_handle);

/* Invokes a `uint64_t (*)(uint64_t)` entrypoint resolved from a hot-reloaded library. */
uint64_t mosaic_hot_call_u64(uint64_t fn_ptr, uint64_t arg);

#ifdef __cplusplus
}
#endif

#endif /* MOSAIC_HOT_H */
