#ifndef MOSAIC_HEADLESS_H
#define MOSAIC_HEADLESS_H

#include "mosaic_platform.h"
#include <stdbool.h>

typedef struct MosaicHeadless {
    uint32_t id, cursor;
    int32_t min_w, min_h;
    MosaicWindowMetrics metrics;
    MosaicWindowPosition position;
    bool focused, minimized, maximized;
    char *title, *script, *next;
    uint64_t limit, due;
} MosaicHeadless;

bool mosaic_headless_open(MosaicHeadless *v, const char *title, int32_t w, int32_t h, bool primary);
bool mosaic_headless_event(MosaicHeadless *v, const char *directive);
bool mosaic_headless_presented(MosaicHeadless *v, uint64_t count);
/* Takes ownership of the optional SDL-allocated text payload. */
void mosaic_headless_enqueue(MosaicEvent event, char *text);

#endif
