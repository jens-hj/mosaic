#ifndef MOSAIC_HOT_H
#define MOSAIC_HOT_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    uint64_t mtime_ns, size;
} MosaicHotFile;

/* One metadata read per poll. A missing file is distinct from a zero timestamp. */
int32_t mosaic_hot_stat(const char *path, MosaicHotFile *out);

/* ABI v1. The host owns the state (one uint64_t) and all calls are synchronous.
 * Only mosaic_entry is callable. The two metadata functions take no arguments.
 * The handle and function pointers are private to the loader. */
uint64_t mosaic_hot_open(const char *path);
int32_t mosaic_hot_verify(uint64_t library, uint64_t version, uint64_t type_hash);
uint64_t mosaic_hot_call_u64(uint64_t library, uint64_t state);
int32_t mosaic_hot_trap(uint64_t library);
void mosaic_hot_close(uint64_t library);

#ifdef __cplusplus
}
#endif

#endif
