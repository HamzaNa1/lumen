#include "video.h"
#include <dlfcn.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <unistd.h>
#include <va/va.h>
#include <va/drm/va_drm.h>
#if defined(__x86_64__)
#include <smmintrin.h>
#endif

#define VA_API(X) \
    X(vaInitialize) X(vaTerminate) X(vaQueryVendorString) X(vaGetConfigAttributes) X(vaCreateConfig) \
    X(vaDestroyConfig) X(vaCreateSurfaces) X(vaDestroySurfaces) X(vaCreateContext) \
    X(vaDestroyContext) X(vaCreateImage) X(vaDestroyImage) X(vaPutImage) X(vaCreateBuffer) \
    X(vaDestroyBuffer) X(vaMapBuffer) X(vaUnmapBuffer) X(vaBeginPicture) X(vaRenderPicture) \
    X(vaEndPicture) X(vaSyncSurface)

enum { VA_SLOTS = 4, VA_REFS = 3, VA_SURFACES = VA_SLOTS + VA_REFS };

typedef struct {
    VideoDevice base;
    void *lib, *drm;
    int fd, initialized, allocated, shared;
    int major, minor;
    VADisplay dpy;
    VAContextID context;
    VAConfigID config;
    VASurfaceID surfaces[VA_SURFACES];
    VAImage upload[VA_SLOTS];
    VABufferID coded[VA_SLOTS];
    unsigned submit_slot, recv_slot;
    VAPictureH264 previous;
    unsigned packed;
    __typeof__(vaSyncBuffer) *sync_buffer;
#define DECLARE(name) __typeof__(name) *name;
    VA_API(DECLARE)
#undef DECLARE
} Va;

typedef struct {
    void *lib, *drm;
    int fd, initialized;
    int major, minor;
    dev_t rdev;
    unsigned active;
    VADisplay dpy;
    __typeof__(vaGetDisplayDRM) *get_display;
    __typeof__(vaSyncBuffer) *sync_buffer;
#define DECLARE(name) __typeof__(name) *name;
    VA_API(DECLARE)
#undef DECLARE
} VaDriver;

static pthread_mutex_t va_driver_mu = PTHREAD_MUTEX_INITIALIZER;
static VaDriver va_driver = { .fd = -1 };

static void va_copy_driver(Va *v, const VaDriver *d) {
    v->dpy = d->dpy;
    v->major = d->major;
    v->minor = d->minor;
    v->sync_buffer = d->sync_buffer;
#define COPY(name) v->name = d->name;
    VA_API(COPY)
#undef COPY
}

static int va_init_driver(VaDriver *d, int fd, dev_t rdev) {
    if (!d->lib) d->lib = dlopen("libva.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!d->drm) d->drm = dlopen("libva-drm.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!d->lib || !d->drm) return 0;
#define LOAD(name) if (!(d->name = dlsym(d->lib, #name))) return 0;
    VA_API(LOAD)
#undef LOAD
    d->sync_buffer = dlsym(d->lib, "vaSyncBuffer");
    d->get_display = dlsym(d->drm, "vaGetDisplayDRM");
    if (!d->get_display || !(d->dpy = d->get_display(fd)) ||
        d->vaInitialize(d->dpy, &d->major, &d->minor)) {
        d->dpy = NULL;
        return 0;
    }
    d->fd = fd;
    d->rdev = rdev;
    d->initialized = 1;
    return 1;
}

static void va_drop_driver_locked(void) {
    if (va_driver.initialized) {
        va_driver.vaTerminate(va_driver.dpy);
        va_driver.initialized = 0;
        va_driver.dpy = NULL;
    }
    if (va_driver.fd >= 0) {
        close(va_driver.fd);
        va_driver.fd = -1;
    }
    va_driver.rdev = 0;
}

void va_warm(const char *path) {
    int fd = open(path, O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    struct stat info;
    if (fd < 0 || fstat(fd, &info) || !S_ISCHR(info.st_mode)) {
        if (fd >= 0) close(fd);
        return;
    }
    pthread_mutex_lock(&va_driver_mu);
    if (va_driver.initialized && va_driver.rdev == info.st_rdev) {
        pthread_mutex_unlock(&va_driver_mu);
        close(fd);
        return;
    }
    if (!va_driver.initialized && va_driver.active == 0) {
        if (!va_init_driver(&va_driver, fd, info.st_rdev)) close(fd);
        pthread_mutex_unlock(&va_driver_mu);
        return;
    }
    pthread_mutex_unlock(&va_driver_mu);
    close(fd);
}

static void va_close_inner(VideoDevice *device, int invalidate) {
    Va *v = (Va *)device;
    for (unsigned i = 0; i < VA_SLOTS; ++i) {
        if (v->coded[i] != VA_INVALID_ID) v->vaDestroyBuffer(v->dpy, v->coded[i]);
        if (v->upload[i].image_id != VA_INVALID_ID) v->vaDestroyImage(v->dpy, v->upload[i].image_id);
    }
    if (v->context != VA_INVALID_ID) v->vaDestroyContext(v->dpy, v->context);
    if (v->allocated) v->vaDestroySurfaces(v->dpy, v->surfaces, VA_SURFACES);
    if (v->config != VA_INVALID_ID) v->vaDestroyConfig(v->dpy, v->config);
    if (v->shared) {
        pthread_mutex_lock(&va_driver_mu);
        if (va_driver.active > 0) va_driver.active--;
        if (invalidate && va_driver.active == 0) va_drop_driver_locked();
        pthread_mutex_unlock(&va_driver_mu);
    } else {
        if (v->initialized) v->vaTerminate(v->dpy);
        if (v->fd >= 0) close(v->fd);
        if (v->drm) dlclose(v->drm);
        if (v->lib) dlclose(v->lib);
    }
    free(v);
}

static void va_close(VideoDevice *device) {
    va_close_inner(device, 0);
}

static int configure(Va *v, VAEntrypoint entry) {
    const VideoConfig *c = &v->base.config;
    VAProfile profile = c->main_profile ? VAProfileH264Main : VAProfileH264ConstrainedBaseline;
    VAConfigAttrib attrs[] = {
        {VAConfigAttribRTFormat, 0}, {VAConfigAttribRateControl, 0},
        {VAConfigAttribEncPackedHeaders, 0}
    };
    if (v->vaGetConfigAttributes(v->dpy, profile, entry, attrs, 3)) return 0;
    for (int i = 0; i < 3; ++i)
        if (attrs[i].value == VA_ATTRIB_NOT_SUPPORTED) attrs[i].value = 0;
    attrs[0].value &= VA_RT_FORMAT_YUV420;
    attrs[1].value &= VA_RC_VBR | VA_RC_CBR;
    if (!attrs[0].value || !attrs[1].value) return 0;
    if (attrs[1].value & VA_RC_VBR) attrs[1].value = VA_RC_VBR;
    attrs[2].value &= VA_ENC_PACKED_HEADER_SEQUENCE | VA_ENC_PACKED_HEADER_PICTURE;
    v->packed = attrs[2].value;
    VAConfigID config;
    if (v->vaCreateConfig(v->dpy, profile, entry, attrs, 3, &config)) return 0;
    v->config = config;
    return 1;
}

static int init_padding(Va *v, VAImage *img) {
    const VideoConfig *c = &v->base.config;
    if (img->width == c->width && img->height == c->height) return 1;
    void *addr = NULL;
    if (v->vaMapBuffer(v->dpy, img->buf, &addr) || !addr) return 0;
    // Some drivers copy the complete macroblock-aligned surface even for a cropped image.
    for (unsigned plane = 0; plane < 2; ++plane) {
        uint8_t *base = (uint8_t *)addr + img->offsets[plane];
        size_t pitch = img->pitches[plane], rows = c->height >> plane;
        int fill = plane ? 128 : 16;
        if (img->width > c->width) {
            for (unsigned row = 0; row < rows; ++row)
                memset(base + row * pitch + c->width, fill, img->width - c->width);
        }
        if (img->height > c->height)
            memset(base + rows * pitch, fill, ((img->height - c->height) >> plane) * pitch);
    }
    return !v->vaUnmapBuffer(v->dpy, img->buf);
}

static int upload(Va *v, unsigned slot, const uint8_t *src) {
    const VideoConfig *c = &v->base.config;
    VAImage *img = &v->upload[slot];
    void *addr = NULL;
    if (v->vaMapBuffer(v->dpy, img->buf, &addr)) return 0;
    if (addr) {
        upload_nv12(c, src, (uint8_t *)addr + img->offsets[0], img->pitches[0],
                    (uint8_t *)addr + img->offsets[1], img->pitches[1]);
    }
    if (v->vaUnmapBuffer(v->dpy, img->buf) || !addr) return 0;
    return !v->vaPutImage(v->dpy, v->surfaces[slot], img->image_id,
                          0, 0, img->width, img->height, 0, 0, img->width, img->height);
}

typedef struct {
    Va *va;
    VABufferID ids[12];
    unsigned count;
} Picture;

static int add(Picture *p, VABufferType kind, size_t size, const void *data) {
    Va *v = p->va;
    if (p->count == sizeof(p->ids) / sizeof(*p->ids) || !size ||
        v->vaCreateBuffer(v->dpy, v->context, kind, size, 1, (void *)data, &p->ids[p->count]))
        return 0;
    ++p->count;
    return 1;
}

static int packed(Picture *p, unsigned kind, const uint8_t *data, size_t len) {
    VAEncPackedHeaderParameterBuffer param = {
        .type = kind, .bit_length = len * 8, .has_emulation_bytes = 1
    };
    return add(p, VAEncPackedHeaderParameterBufferType, sizeof(param), &param) &&
           add(p, VAEncPackedHeaderDataBufferType, len, data);
}

static int sequence(Picture *p, const uint8_t *sps, size_t len) {
    const VideoConfig *c = &p->va->base.config;
    unsigned right = (16 - c->width % 16) % 16;
    unsigned bottom = (16 - c->height % 16) % 16;
    VAEncSequenceParameterBufferH264 seq = {
        .level_idc = c->level, .intra_period = c->gop, .intra_idr_period = c->gop,
        .ip_period = 1, .bits_per_second = c->bitrate, .max_num_ref_frames = 1,
        .picture_width_in_mbs = (c->width + 15) / 16, .picture_height_in_mbs = (c->height + 15) / 16,
        .seq_fields.bits = { .chroma_format_idc = 1, .frame_mbs_only_flag = 1,
            .direct_8x8_inference_flag = 1, .log2_max_frame_num_minus4 = 4,
            .pic_order_cnt_type = 0, .log2_max_pic_order_cnt_lsb_minus4 = 4 },
        .frame_cropping_flag = right || bottom, .frame_crop_right_offset = right / 2,
        .frame_crop_bottom_offset = bottom / 2, .vui_parameters_present_flag = 1,
        .vui_fields.bits = { .timing_info_present_flag = 1, .fixed_frame_rate_flag = 1 },
        .num_units_in_tick = c->fps_den, .time_scale = c->fps_num * 2
    };
    struct {
        VAEncMiscParameterType type;
        VAEncMiscParameterRateControl rc;
    } rate = { VAEncMiscParameterTypeRateControl, { .bits_per_second = c->bitrate,
        .target_percentage = 70, .window_size = 2000, .initial_qp = 25,
        .rc_flags.bits = { .disable_frame_skip = 1 } } };
    struct {
        VAEncMiscParameterType type;
        VAEncMiscParameterFrameRate fps;
    } timing = { VAEncMiscParameterTypeFrameRate, { .framerate = (c->fps_den << 16) | c->fps_num } };
    struct {
        VAEncMiscParameterType type;
        VAEncMiscParameterHRD hrd;
    } hrd = { VAEncMiscParameterTypeHRD, { .initial_buffer_fullness = c->bitrate,
                                             .buffer_size = c->bitrate * 2 } };
    return add(p, VAEncSequenceParameterBufferType, sizeof(seq), &seq) &&
           (!(p->va->packed & VA_ENC_PACKED_HEADER_SEQUENCE) ||
                packed(p, VAEncPackedHeaderSequence, sps, len)) &&
           add(p, VAEncMiscParameterBufferType, sizeof(rate), &rate) &&
           add(p, VAEncMiscParameterBufferType, sizeof(timing), &timing) &&
           add(p, VAEncMiscParameterBufferType, sizeof(hrd), &hrd);
}

#if defined(__x86_64__)
// Coded buffers can be write-combined. Ordinary reads can issue one bus transaction per byte.
__attribute__((target("sse4.1")))
static void stream_copy(uint8_t *dst, const uint8_t *src, size_t size) {
    _mm_mfence();
    for (; size >= 16; src += 16, dst += 16, size -= 16)
        _mm_storeu_si128((__m128i *)dst, _mm_stream_load_si128((__m128i *)src));
    memcpy(dst, src, size);
}
#endif

static void copy_coded(uint8_t *dst, const uint8_t *src, size_t size) {
#if defined(__x86_64__)
    if (!((uintptr_t)src & 15) && __builtin_cpu_supports("sse4.1")) {
        stream_copy(dst, src, size);
        return;
    }
#endif
    for (; size >= 64; src += 64, dst += 64, size -= 64) memcpy(dst, src, 64);
    memcpy(dst, src, size);
}

static int va_receive(VideoDevice *device, uint8_t *out, size_t cap) {
    Va *v = (Va *)device;
    unsigned slot = v->recv_slot;
    v->recv_slot = (slot + 1u) % VA_SLOTS;
    VAStatus rc = v->sync_buffer ? v->sync_buffer(v->dpy, v->coded[slot], 2000000000ULL)
                                 : VA_STATUS_ERROR_UNIMPLEMENTED;
    if (rc == VA_STATUS_ERROR_UNIMPLEMENTED) rc = v->vaSyncSurface(v->dpy, v->surfaces[slot]);
    if (!out || !cap) return rc ? -1 : 0;
    void *data = NULL;
    if (rc || v->vaMapBuffer(v->dpy, v->coded[slot], &data)) return -1;
    size_t written = 0;
    unsigned count = 0;
    for (VACodedBufferSegment *s = data; s; s = s->next) {
        if (++count > 4096 || s->size > cap - written || !s->buf || s->bit_offset ||
            s->status & (VA_CODED_BUF_STATUS_BAD_BITSTREAM | VA_CODED_BUF_STATUS_SLICE_OVERFLOW_MASK |
                         VA_CODED_BUF_STATUS_FRAME_SIZE_OVERFLOW)) {
            written = 0;
            break;
        }
        copy_coded(out + written, s->buf, s->size);
        written += s->size;
    }
    if (v->vaUnmapBuffer(v->dpy, v->coded[slot]) || !written) return -1;
    return (int)written;
}

static int va_submit(VideoDevice *device, uint32_t frame, const uint8_t *src,
                     const uint8_t *sps, size_t sps_len, const uint8_t *pps, size_t pps_len) {
    Va *v = (Va *)device;
    const VideoConfig *c = &device->config;
    unsigned slot = v->submit_slot;
    if (!upload(v, slot, src)) return -1;
    unsigned pos = frame % c->gop;
    int key = pos == 0;
    VAPictureH264 invalid = { .picture_id = VA_INVALID_SURFACE, .flags = VA_PICTURE_H264_INVALID };
    VAEncPictureParameterBufferH264 pic = {
        .CurrPic = { .picture_id = v->surfaces[VA_SLOTS + frame % VA_REFS], .frame_idx = pos & 255,
                     .TopFieldOrderCnt = 2 * pos, .BottomFieldOrderCnt = 2 * pos },
        .coded_buf = v->coded[slot], .frame_num = pos & 255, .pic_init_qp = 26,
        .pic_fields.bits = { .idr_pic_flag = key, .reference_pic_flag = 1,
            .entropy_coding_mode_flag = c->main_profile, .deblocking_filter_control_present_flag = 1 }
    };
    VAEncSliceParameterBufferH264 slice = {
        .num_macroblocks = ((c->width + 15) / 16) * ((c->height + 15) / 16),
        .macroblock_info = VA_INVALID_ID, .slice_type = key ? 2 : 0,
        .idr_pic_id = (frame / c->gop) & 1, .pic_order_cnt_lsb = (2 * pos) & 255
    };
    for (int i = 0; i < 16; ++i) pic.ReferenceFrames[i] = invalid;
    for (int i = 0; i < 32; ++i) slice.RefPicList0[i] = slice.RefPicList1[i] = invalid;
    if (!key) pic.ReferenceFrames[0] = slice.RefPicList0[0] = v->previous;

    Picture p = { .va = v };
    int result = -1;
    if ((key && !sequence(&p, sps, sps_len)) ||
        !add(&p, VAEncPictureParameterBufferType, sizeof(pic), &pic) ||
        (key && (v->packed & VA_ENC_PACKED_HEADER_PICTURE) &&
            !packed(&p, VAEncPackedHeaderPicture, pps, pps_len)) ||
        !add(&p, VAEncSliceParameterBufferType, sizeof(slice), &slice)) goto done;
    if (v->vaBeginPicture(v->dpy, v->context, v->surfaces[slot])) goto done;
    VAStatus status = v->vaRenderPicture(v->dpy, v->context, p.ids, p.count);
    if (v->vaEndPicture(v->dpy, v->context) || status) goto done;
    result = 0;
    v->submit_slot = (slot + 1u) % VA_SLOTS;
    v->previous = pic.CurrPic;
    v->previous.flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE;
done:
    for (unsigned i = 0; i < p.count; ++i) v->vaDestroyBuffer(v->dpy, p.ids[i]);
    return result;
}

VideoDevice *va_open(const VideoConfig *c, const char *path) {
    Va *v = calloc(1, sizeof(*v));
    if (!v) return NULL;
    v->base = (VideoDevice){ .config = *c, .submit = va_submit, .receive = va_receive, .close = va_close, .max_pending = VA_SLOTS };
    v->config = v->context = VA_INVALID_ID;
    v->fd = -1;
    for (unsigned s = 0; s < VA_SLOTS; ++s) v->coded[s] = v->upload[s].image_id = VA_INVALID_ID;
    int fd = open(path, O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    struct stat info;
    if (fd < 0 || fstat(fd, &info) || !S_ISCHR(info.st_mode)) {
        if (fd >= 0) close(fd);
        free(v);
        return NULL;
    }
    pthread_mutex_lock(&va_driver_mu);
    if (va_driver.initialized && va_driver.rdev == info.st_rdev) {
        va_driver.active++;
        v->shared = 1;
        va_copy_driver(v, &va_driver);
        pthread_mutex_unlock(&va_driver_mu);
        close(fd);
    } else if (!va_driver.initialized && va_driver.active == 0) {
        if (va_init_driver(&va_driver, fd, info.st_rdev)) {
            va_driver.active = 1;
            v->shared = 1;
            va_copy_driver(v, &va_driver);
            pthread_mutex_unlock(&va_driver_mu);
        } else {
            pthread_mutex_unlock(&va_driver_mu);
            close(fd);
            free(v);
            return NULL;
        }
    } else {
        pthread_mutex_unlock(&va_driver_mu);
        v->fd = fd;
        v->lib = dlopen("libva.so.2", RTLD_NOW | RTLD_LOCAL);
        v->drm = dlopen("libva-drm.so.2", RTLD_NOW | RTLD_LOCAL);
        if (!v->lib || !v->drm) goto fail;
#define LOAD(name) if (!(v->name = dlsym(v->lib, #name))) goto fail;
        VA_API(LOAD)
#undef LOAD
        v->sync_buffer = dlsym(v->lib, "vaSyncBuffer");
        __typeof__(vaGetDisplayDRM) *get_display = dlsym(v->drm, "vaGetDisplayDRM");
        if (!get_display || !(v->dpy = get_display(v->fd)) || v->vaInitialize(v->dpy, &v->major, &v->minor))
            goto fail;
        v->initialized = 1;
    }
    int major = v->major, minor = v->minor;
    if (!configure(v, VAEntrypointEncSlice) && !configure(v, VAEntrypointEncSliceLP)) goto fail;
    unsigned w = (c->width + 15) & ~15u, h = (c->height + 15) & ~15u;
    if (v->vaCreateSurfaces(v->dpy, VA_RT_FORMAT_YUV420, w, h, v->surfaces, VA_SURFACES, NULL, 0))
        goto fail;
    v->allocated = 1;
    if (v->vaCreateContext(v->dpy, v->config, w, h, VA_PROGRESSIVE, v->surfaces, VA_SURFACES, &v->context))
        goto fail;
    VAImageFormat format = { .fourcc = VA_FOURCC_NV12, .byte_order = VA_LSB_FIRST, .bits_per_pixel = 12 };
    for (unsigned s = 0; s < VA_SLOTS; ++s) {
        if (v->vaCreateImage(v->dpy, &format, w, h, &v->upload[s])) goto fail;
        if (v->upload[s].width != w || v->upload[s].height != h ||
            v->upload[s].format.fourcc != VA_FOURCC_NV12 || v->upload[s].num_planes < 2) goto fail;
        for (unsigned i = 0; i < 2; ++i) {
            if (v->upload[s].pitches[i] < w ||
                v->upload[s].offsets[i] + (uint64_t)v->upload[s].pitches[i] * (h >> i) > v->upload[s].data_size)
                goto fail;
        }
        if (!init_padding(v, &v->upload[s])) goto fail;
    }
    unsigned cap = w * h / 2 + 262144;
    if (cap < c->bitrate / 3) cap = c->bitrate / 3;
    if (cap < 262144) cap = 262144;
    if (cap > 16777216) cap = 16777216;
    // Mesa 22 (VA-API <= 1.17) leaves the coded segment's status and bit_offset untouched;
    // newer Mesa allocates only the segment header for buf->data and overflows if initial != NULL.
    const char *vendor = v->vaQueryVendorString(v->dpy);
    void *initial = NULL;
    if (vendor && strstr(vendor, "Mesa") && (major < 1 || (major == 1 && minor <= 17))) {
        initial = calloc(1, cap);
        if (!initial) goto fail;
    }
    for (unsigned s = 0; s < VA_SLOTS; ++s) {
        VAStatus rc = v->vaCreateBuffer(v->dpy, v->context, VAEncCodedBufferType, cap, 1, initial, &v->coded[s]);
        if (rc) {
            free(initial);
            goto fail;
        }
    }
    free(initial);
    return &v->base;
fail:
    va_close_inner(&v->base, 1);
    return NULL;
}
