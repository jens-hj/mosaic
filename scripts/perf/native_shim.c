// Linux only. One fresh process per workload. Count commands when submitted,
// excluding the final readback submission from the presentation count.
#define _GNU_SOURCE
#include <webgpu/webgpu.h>
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define REAL(f) ((__typeof__(&f))dlsym(RTLD_NEXT, #f))
typedef unsigned long long Count;
typedef struct { Count passes, loads, bytes, draws, copies; } Work;
static Work total, recording;
static Count live, peak, presents, uploads, submits, started;
static unsigned width, height;
static FILE *out;
static int idle;
static Count clock_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (Count)t.tv_sec * 1000000000 + t.tv_nsec;
}
__attribute__((constructor)) static void start(void) {
    const char *path = getenv("PERF_LOG");
    if (!path) return;
    unsetenv("LD_PRELOAD");
    out = fopen(path, "wx");
    if (!out) abort();
    idle = getenv("PERF_IDLE") != NULL;
    started = clock_ns();
    fprintf(out, "start %d\n", getpid());
    fflush(out);
}
uint64_t SDL_GetTicksNS(void) {
    static uint64_t ticks = 1000000000;
    return idle ? clock_ns() - started : (ticks += 16666667);
}

typedef struct {
    WGPUTexture tex;
    WGPUTextureView view;
    unsigned w, h, stride;
    Count bytes;
    int screen;
} Texture;
static Texture textures[8192], views[8192];
static Texture *lookup(Texture *items, void *key, int view) {
    for (size_t i = 0; i < 8192; ++i)
        if ((view ? (void *)items[i].view : (void *)items[i].tex) == key) return &items[i];
    abort();
}
WGPUTexture wgpuDeviceCreateTexture(WGPUDevice dev, const WGPUTextureDescriptor *d) {
    WGPUTexture tex = REAL(wgpuDeviceCreateTexture)(dev, d);
    if (!tex || idle) return tex;
    Texture *t = lookup(textures, NULL, 0);
    t->tex = tex;
    t->w = d->size.width;
    t->h = d->size.height;
    t->stride = d->format == WGPUTextureFormat_R8Unorm ? 1 : 4;
    t->bytes = (Count)t->w * t->h * t->stride * d->sampleCount;
    t->screen = d->label.data && d->label.length == 15 && !memcmp(d->label.data, "mosaic_headless", 15);
    if (t->screen) { width = t->w; height = t->h; }
    live += t->bytes;
    if (live > peak) peak = live;
    return tex;
}
void wgpuTextureRelease(WGPUTexture tex) {
    if (!idle && tex) {
        Texture *t = lookup(textures, tex, 0);
        live -= t->bytes;
        t->tex = NULL;
    }
    REAL(wgpuTextureRelease)(tex);
}
WGPUTextureView wgpuTextureCreateView(WGPUTexture tex, const WGPUTextureViewDescriptor *d) {
    WGPUTextureView v = REAL(wgpuTextureCreateView)(tex,d);
    if (v && !idle) {
        Texture *t = lookup(views,NULL,1);
        *t = *lookup(textures,tex,0);
        t->view = v;
    }
    return v;
}
void wgpuTextureViewRelease(WGPUTextureView v) {
    if (!idle && v) lookup(views,v,1)->view = NULL;
    REAL(wgpuTextureViewRelease)(v);
}
WGPURenderPassEncoder wgpuCommandEncoderBeginRenderPass(WGPUCommandEncoder e, const WGPURenderPassDescriptor *d) {
    if (!idle) {
        recording.passes++;
        for (size_t i=0; i<d->colorAttachmentCount; i++) {
            const WGPURenderPassColorAttachment *a = &d->colorAttachments[i];
            Texture *t = lookup(views,a->view,1);
            int load = a->loadOp == WGPULoadOp_Load;
            recording.loads += load && !t->screen && t->w == width && t->h == height;
            recording.bytes += t->bytes * (load + (a->storeOp == WGPUStoreOp_Store));
            Dl_info info;
            void *pc = __builtin_return_address(0);
            if (!dladdr(pc, &info)) abort();
            fprintf(out,"pass %zx %u %u %d %d\n",(size_t)pc-(size_t)info.dli_fbase,t->w,t->h,load,t->screen);
        }
    }
    return REAL(wgpuCommandEncoderBeginRenderPass)(e,d);
}
void wgpuRenderPassEncoderDraw(WGPURenderPassEncoder p,uint32_t a,uint32_t b,uint32_t c,uint32_t d) {
    recording.draws++;
    REAL(wgpuRenderPassEncoderDraw)(p,a,b,c,d);
}
void wgpuQueueWriteBuffer(WGPUQueue q,WGPUBuffer b,uint64_t at,const void *data,size_t size) {
    uploads += size;
    REAL(wgpuQueueWriteBuffer)(q,b,at,data,size);
}
void wgpuQueueWriteTexture(WGPUQueue q,const WGPUTexelCopyTextureInfo *to,const void *data,size_t size,
                           const WGPUTexelCopyBufferLayout *layout,const WGPUExtent3D *s) {
    if (!idle) uploads += (Count)s->width*s->height*lookup(textures,to->texture,0)->stride;
    REAL(wgpuQueueWriteTexture)(q,to,data,size,layout,s);
}
void wgpuCommandEncoderCopyTextureToTexture(WGPUCommandEncoder e,const WGPUTexelCopyTextureInfo *from,
                                           const WGPUTexelCopyTextureInfo *to,const WGPUExtent3D *s) {
    if (!idle) recording.copies += (Count)s->width*s->height*lookup(textures,from->texture,0)->stride;
    REAL(wgpuCommandEncoderCopyTextureToTexture)(e,from,to,s);
}
void wgpuQueueSubmit(WGPUQueue q,size_t n,WGPUCommandBuffer const *cmd) {
    if (idle) {
        fprintf(out,"submit %llu\n",clock_ns()-started);
        fflush(out);
    } else {
        submits++;
        presents += recording.passes > 0;
        total.passes += recording.passes;
        total.draws += recording.draws;
        total.bytes += recording.bytes;
        total.loads += recording.loads;
        total.copies += recording.copies;
        recording = (Work){0};
    }
    REAL(wgpuQueueSubmit)(q,n,cmd);
}
__attribute__((destructor)) static void finish(void) {
    if (!out) return;
    struct timespec t;
    clock_gettime(CLOCK_PROCESS_CPUTIME_ID,&t);
    fprintf(out,"{\"process_cpu_ms\":%.6f,\"totals\":{\"presents\":%llu,\"passes\":%llu,\"page_reloads\":%llu,"
            "\"logical_attachment_bytes\":%llu,\"copy_bytes\":%llu,\"upload_bytes\":%llu,"
            "\"draws\":%llu,\"submits\":%llu,\"texture_bytes_peak\":%llu}}\n",
            1000.*t.tv_sec+t.tv_nsec/1e6,presents,total.passes,total.loads,total.bytes,total.copies,uploads,total.draws,submits,peak);
    fclose(out);
}

// Headless dumps overwrite a single pathname on each present. Preserve every
// tick in the isolated process directory without changing the app.
FILE *fopen(const char *path, const char *mode) {
    static unsigned frame;
    const char *dump = getenv("PERF_FRAMES");
    if (dump && strcmp(mode,"wb")==0 && strcmp(path,dump)==0) {
        char file[4096];
        if (snprintf(file,sizeof(file),"%s.%u",dump,frame++) >= (int)sizeof(file)) abort();
        return REAL(fopen)(file,mode);
    }
    return REAL(fopen)(path,mode);
}
