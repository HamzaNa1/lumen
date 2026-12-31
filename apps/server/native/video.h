#pragma once

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#if defined(__x86_64__) || defined(__SSE2__)
#include <emmintrin.h>
#endif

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
    int max_pending;
};

VideoDevice *va_open(const VideoConfig *, const char *);
void va_warm(const char *);
VideoDevice *nv_open(const VideoConfig *, int);

static inline void upload_nv12(const VideoConfig *c, const uint8_t *restrict src, uint8_t *restrict y,
                               size_t y_pitch, uint8_t *restrict uv, size_t uv_pitch) {
    if (y_pitch == c->width) {
        memcpy(y, src, (size_t)c->width * c->height);
        src += (size_t)c->width * c->height;
    } else {
        for (unsigned row = 0; row < c->height; ++row) {
            memcpy(y, src, c->width);
            src += c->width;
            y += y_pitch;
        }
    }
    const uint8_t *v = src + (size_t)c->width * c->height / 4;
    const unsigned cw = c->width / 2;
    for (unsigned row = 0; row < c->height / 2; ++row) {
        unsigned x = 0;
#if defined(__x86_64__) || defined(__SSE2__)
        for (; x + 16 <= cw; x += 16) {
            __m128i vu = _mm_loadu_si128((const __m128i *)(src + x));
            __m128i vv = _mm_loadu_si128((const __m128i *)(v + x));
            _mm_storeu_si128((__m128i *)(uv + 2 * x), _mm_unpacklo_epi8(vu, vv));
            _mm_storeu_si128((__m128i *)(uv + 2 * x + 16), _mm_unpackhi_epi8(vu, vv));
        }
#endif
        for (; x < cw; ++x) {
            uv[2 * x] = src[x];
            uv[2 * x + 1] = v[x];
        }
        src += cw;
        v += cw;
        uv += uv_pitch;
    }
}
