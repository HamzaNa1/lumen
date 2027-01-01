#pragma once

#include <stdint.h>
#include <string.h>

typedef enum { COPY_BYTES, OPAQUE_RGB, OPAQUE_BGR } VideoCopy;

#if defined(__x86_64__)
#include <smmintrin.h>

static int streaming_supported(void) {
#ifdef _WIN32
    return IsProcessorFeaturePresent(PF_SSE4_1_INSTRUCTIONS_AVAILABLE);
#else
    return __builtin_cpu_supports("sse4.1");
#endif
}

// GPU surfaces can be write-combined. Stream whole blocks into the playback queue
// and fence the writes before handing the frame to the next thread.
__attribute__((target("sse4.1")))
static void stream_rows(uint8_t *dst, const uint8_t *src, size_t row, size_t pitch, size_t rows, VideoCopy mode) {
    const __m128i swap = _mm_setr_epi8(2,1,0,3, 6,5,4,7, 10,9,8,11, 14,13,12,15);
    const __m128i alpha = _mm_set1_epi32((int)0xff000000u);
    _mm_mfence();
    for (size_t y = 0; y < rows; ++y) {
        for (size_t x = 0; x < row; x += 16) {
            __m128i pixels = _mm_stream_load_si128((__m128i *)(src + y * pitch + x));
            if (mode == OPAQUE_BGR) pixels = _mm_shuffle_epi8(pixels, swap);
            if (mode != COPY_BYTES) pixels = _mm_or_si128(pixels, alpha);
            _mm_stream_si128((__m128i *)(dst + y * row + x), pixels);
        }
    }
    _mm_sfence();
}
#endif

static void copy_video_rows(uint8_t *restrict dst, const uint8_t *restrict src,
                            size_t row, size_t pitch, size_t rows, VideoCopy mode) {
#if defined(__x86_64__)
    if (!(((uintptr_t)dst | (uintptr_t)src | row | pitch) & 15) && streaming_supported()) {
        stream_rows(dst, src, row, pitch, rows, mode);
        return;
    }
#endif
    if (mode == COPY_BYTES && row == pitch) {
        memcpy(dst, src, row * rows);
        return;
    }
    for (size_t y = 0; y < rows; ++y) {
        const uint8_t *from = src + y * pitch;
        uint8_t *to = dst + y * row;
        if (mode == COPY_BYTES) memcpy(to, from, row);
        else for (size_t x = 0; x < row; x += 4) {
            to[x] = from[x + (mode == OPAQUE_BGR ? 2 : 0)];
            to[x+1] = from[x+1];
            to[x+2] = from[x + (mode == OPAQUE_BGR ? 0 : 2)];
            to[x+3] = 255;
        }
    }
}
