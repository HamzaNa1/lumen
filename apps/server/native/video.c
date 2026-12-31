#include "video.h"

void lumen_video_warm(int va, const char *device) {
#ifdef __linux__
    if (!va || !device) return;
    const char prefix[] = "/dev/dri/renderD";
    if (strncmp(device, prefix, sizeof(prefix) - 1)) return;
    const char *digits = device + sizeof(prefix) - 1;
    size_t n = strspn(digits, "0123456789");
    if (n == 0 || n > 5 || digits[n]) return;
    va_warm(device);
#else
    (void)va;
    (void)device;
#endif
}

uintptr_t lumen_video_open(const VideoConfig *c, int va, const char *device) {
#ifdef __linux__
    if (!c->width || !c->height || (c->width | c->height) & 1 || c->width > 8192 ||
        c->height > 8192 || c->width * c->height > 16777216 ||
        !c->fps_num || !c->fps_den || c->fps_num > 65535 || c->fps_den > 65535 ||
        !c->bitrate || c->bitrate > 100000000 || !c->gop) return 0;
    const char prefix[] = "/dev/dri/renderD";
    if (va && strncmp(device, prefix, sizeof(prefix) - 1)) return 0;
    const char *digits = device + (va ? sizeof(prefix) - 1 : 0);
    size_t n = strspn(digits, "0123456789");
    if (n == 0 || n > 5 || digits[n]) return 0;
    return (uintptr_t)(va ? va_open(c, device) : nv_open(c, atoi(digits)));
#else
    return 0;
#endif
}

int lumen_video_submit(uintptr_t handle, uint32_t frame, const uint8_t *src, size_t bytes,
                       const uint8_t *sps, size_t sps_len, const uint8_t *pps, size_t pps_len) {
    VideoDevice *device = (VideoDevice *)handle;
    int limit = device && device->max_pending > 0 ? device->max_pending : 1;
    if (!device || device->pending >= limit || bytes != device->config.width * device->config.height * 3 / 2 ||
        sps_len > 65535 || pps_len > 65535) return -1;
    if (device->submit(device, frame, src, sps, sps_len, pps, pps_len)) return -1;
    device->pending++;
    return 0;
}

int lumen_video_receive(uintptr_t handle, uint8_t *out, size_t cap) {
    VideoDevice *device = (VideoDevice *)handle;
    if (!device || device->pending <= 0 || !cap || cap > 16777216) return -1;
    device->pending--;
    return device->receive(device, out, cap);
}

void lumen_video_close(uintptr_t handle) {
    VideoDevice *device = (VideoDevice *)handle;
    if (!device) return;
    while (device->pending > 0) {
        device->pending--;
        device->receive(device, NULL, 0);
    }
    device->close(device);
}
