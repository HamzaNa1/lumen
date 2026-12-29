#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
    uint32_t width, height, fps_num, fps_den, bitrate, gop, main_profile, level;
} VideoConfig;

typedef struct VideoDevice VideoDevice;

struct VideoDevice {
    VideoConfig config;
    int (*submit)(VideoDevice *, uint32_t, const uint8_t *, const uint8_t *, size_t,
                  const uint8_t *, size_t);
    int (*receive)(VideoDevice *, uint8_t *, size_t);
    void (*close)(VideoDevice *);
    int pending;
};

VideoDevice *va_open(const VideoConfig *, const char *);
VideoDevice *nv_open(const VideoConfig *, int);

static inline void upload_nv12(const VideoConfig *c, const uint8_t *restrict src, uint8_t *restrict y,
                               size_t y_pitch, uint8_t *restrict uv, size_t uv_pitch) {
    if (y_pitch == c->width) {
        memcpy(y, src, c->width * c->height);
        src += c->width * c->height;
    } else {
        for (unsigned row = 0; row < c->height; ++row) {
            memcpy(y, src, c->width);
            src += c->width;
            y += y_pitch;
        }
    }
    const uint8_t *v = src + c->width * c->height / 4;
    for (unsigned row = 0; row < c->height / 2; ++row) {
        for (unsigned x = 0; x < c->width; x += 2) {
            uv[x] = *src++;
            uv[x + 1] = *v++;
        }
        uv += uv_pitch;
    }
}
