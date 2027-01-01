#include <dlfcn.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <va/va.h>
#include <va/drm/va_drm.h>
#include <va/va_vpp.h>

enum { AVC = 0x61766331, HEVC = 0x68766331, AV1 = 0x61763031, VP8 = 0x76703038, VP9 = 0x76703039,
       MPEG2 = 0x6d703276, JPEG = 0x6a706567, MAX_SURFACES = 18 };

#define VA_API(X) \
    X(vaInitialize) X(vaTerminate) X(vaQueryVendorString) X(vaCreateConfig) X(vaDestroyConfig) \
    X(vaCreateSurfaces) X(vaDestroySurfaces) X(vaCreateContext) X(vaDestroyContext) \
    X(vaBeginPicture) X(vaRenderPicture) X(vaEndPicture) X(vaSyncSurface) \
    X(vaCreateBuffer) X(vaDestroyBuffer) X(vaMapBuffer) X(vaUnmapBuffer) \
    X(vaGetImage) X(vaCreateImage) X(vaDestroyImage) X(vaDeriveImage)

typedef struct {
    void *lib, *drm;
    int fd, initialized;
    VADisplay dpy;
    uint32_t codec, depth, width, height, matrix, plane_range, count, allocated;
    VAContextID context, vpp;
    VAConfigID config, processing;
    VASurfaceID frames[MAX_SURFACES], output;
    uint32_t fourcc, output_width, output_height;
    VARectangle crop;
    VAImage staging;
    __typeof__(vaGetDisplayDRM) *get_display;
    __typeof__(vaSyncSurface2) *sync_surface;
#define MEMBER(name) __typeof__(name) *name;
    VA_API(MEMBER)
#undef MEMBER
} Decoder;

static int load_va(Decoder *d) {
    d->lib = dlopen("libva.so.2", RTLD_NOW | RTLD_LOCAL);
    d->drm = dlopen("libva-drm.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!d->lib || !d->drm) return 0;
#define LOAD(name) if (!(d->name = dlsym(d->lib, #name))) return 0;
    VA_API(LOAD)
#undef LOAD
    d->get_display = dlsym(d->drm, "vaGetDisplayDRM");
    d->sync_surface = dlsym(d->lib, "vaSyncSurface2");
    return d->get_display != NULL;
}

static void clear_output(Decoder *d) {
    if (d->staging.image_id != VA_INVALID_ID) d->vaDestroyImage(d->dpy, d->staging.image_id);
    if (d->vpp != VA_INVALID_ID) d->vaDestroyContext(d->dpy, d->vpp);
    if (d->output != VA_INVALID_ID) d->vaDestroySurfaces(d->dpy, &d->output, 1);
    d->vpp = d->output = d->staging.image_id = VA_INVALID_ID;
}

static void close_device(Decoder *d) {
    if (d->initialized) {
        clear_output(d);
        if (d->processing != VA_INVALID_ID) d->vaDestroyConfig(d->dpy, d->processing);
        if (d->context != VA_INVALID_ID) d->vaDestroyContext(d->dpy, d->context);
        if (d->allocated) d->vaDestroySurfaces(d->dpy, d->frames, (int)d->count);
        if (d->config != VA_INVALID_ID) d->vaDestroyConfig(d->dpy, d->config);
        d->vaTerminate(d->dpy);
    }
    if (d->fd >= 0) close(d->fd);
    d->fd = -1;
    d->initialized = d->allocated = 0;
    d->context = d->config = d->processing = VA_INVALID_ID;
}

void lumen_video_close(uintptr_t handle) {
    Decoder *d = (Decoder *)handle;
    if (!d) return;
    close_device(d);
    if (d->drm) dlclose(d->drm);
    if (d->lib) dlclose(d->lib);
    free(d);
}

static int open_device(Decoder *d, const char *path, VAProfile profile) {
    d->fd = open(path, O_CLOEXEC | O_NOFOLLOW | O_RDWR);
    if (d->fd < 0) return 0;
    struct stat st;
    if (fstat(d->fd, &st) || !S_ISCHR(st.st_mode)) return 0;
    d->dpy = d->get_display(d->fd);
    if (!d->dpy) return 0;
    int major, minor;
    if (d->vaInitialize(d->dpy, &major, &minor) != VA_STATUS_SUCCESS) return 0;
    d->initialized = 1;
    const char *vendor = d->vaQueryVendorString(d->dpy);
    if (!vendor || strstr(vendor, "llvmpipe") || strstr(vendor, "softpipe")) return 0;
    uint32_t rt = d->depth == 10 ? VA_RT_FORMAT_YUV420_10 : VA_RT_FORMAT_YUV420;
    VAConfigAttrib attr = {VAConfigAttribRTFormat, rt};
    if (d->vaCreateConfig(d->dpy, profile, VAEntrypointVLD, &attr, 1, &d->config)) return 0;
    VASurfaceAttrib fmt = {
        .type = VASurfaceAttribPixelFormat, .flags = VA_SURFACE_ATTRIB_SETTABLE,
        .value = {.type = VAGenericValueTypeInteger, .value.i = d->depth == 10 ? VA_FOURCC_P010 : VA_FOURCC_NV12}
    };
    if (d->vaCreateSurfaces(d->dpy, rt, d->width, d->height, d->frames, d->count, &fmt, 1)) return 0;
    d->allocated = 1;
    if (d->vaCreateContext(d->dpy, d->config, (int)d->width, (int)d->height, VA_PROGRESSIVE,
                           d->frames, (int)d->count, &d->context)) return 0;
    if (d->vaCreateConfig(d->dpy, VAProfileNone, VAEntrypointVideoProc, NULL, 0, &d->processing))
        d->processing = VA_INVALID_ID;
    return 1;
}

uintptr_t lumen_video_open(uint32_t codec, uint32_t profile, uint32_t matrix, uint32_t coded_w, uint32_t coded_h,
                           uint32_t depth, uint32_t count, uint32_t left, uint32_t top, uint32_t width, uint32_t height, uint32_t plane_range) {
    if (coded_w > 4096 || coded_h > 2304 || !width || !height || left >= coded_w || top >= coded_h ||
        width > coded_w - left || height > coded_h - top || (width | height | left | top) & 1 ||
        (depth != 8 && depth != 10) || !count || count > MAX_SURFACES || plane_range > 2 ||
        (!plane_range && matrix != 1 && matrix != 6)) return 0;
    VAProfile id;
    if (codec == AVC && depth == 8)
        id = profile == 66 ? VAProfileH264ConstrainedBaseline : profile == 77 ? VAProfileH264Main : VAProfileH264High;
    else if (codec == HEVC) id = depth == 10 ? VAProfileHEVCMain10 : VAProfileHEVCMain;
    else if (codec == JPEG && depth == 8) id = VAProfileJPEGBaseline;
    else if (codec == MPEG2 && depth == 8) id = VAProfileMPEG2Main;
    else if (codec == AV1 && profile == 0) id = VAProfileAV1Profile0;
    else if (codec == VP8 && depth == 8) id = VAProfileVP8Version0_3;
    else if (codec == VP9) id = depth == 10 ? VAProfileVP9Profile2 : VAProfileVP9Profile0;
    else return 0;
    Decoder *d = calloc(1, sizeof(*d));
    if (!d) return 0;
    d->fd = -1;
    d->context = d->config = d->vpp = d->processing = d->output = d->staging.image_id = VA_INVALID_ID;
    d->width = coded_w;
    d->height = coded_h;
    d->count = count;
    d->depth = depth;
    d->codec = codec;
    d->matrix = matrix;
    d->plane_range = plane_range;
    d->crop = (VARectangle){(int16_t)left, (int16_t)top, (uint16_t)width, (uint16_t)height};
    if (load_va(d)) {
        for (int i = 128; i < 144; ++i) {
            char path[40];
            snprintf(path, sizeof(path), "/dev/dri/renderD%d", i);
            if (open_device(d, path, id)) return (uintptr_t)d;
            close_device(d);
        }
    }
    lumen_video_close((uintptr_t)d);
    return 0;
}

static int submit(Decoder *d, VAContextID context, VASurfaceID target, VABufferID *buffers, int count) {
    if (d->vaBeginPicture(d->dpy, context, target)) return 0;
    VAStatus status = d->vaRenderPicture(d->dpy, context, buffers, count);
    return !d->vaEndPicture(d->dpy, context) && !status;
}

static int surface(Decoder *d, VASurfaceID *id) {
    if (*id == VA_INVALID_ID) return 1;
    if (*id >= d->count) return 0;
    *id = d->frames[*id];
    return 1;
}

// Blood writes the stable little-endian libva records, using temporary slot numbers in place of driver surface IDs.
_Static_assert(sizeof(VAPictureParameterBufferH264) == 672 && sizeof(VAIQMatrixBufferH264) == 240 &&
               sizeof(VASliceParameterBufferH264) == 3128, "AVC VLD layout");
_Static_assert(sizeof(VAPictureParameterBufferHEVC) == 604 && sizeof(VAIQMatrixBufferHEVC) == 1016 &&
               sizeof(VASliceParameterBufferHEVC) == 264, "HEVC VLD layout");

_Static_assert(sizeof(VADecPictureParameterBufferAV1) == 1160 && sizeof(VASliceParameterBufferAV1) == 40 &&
               offsetof(VADecPictureParameterBufferAV1, wm) == 732, "AV1 VLD layout");
_Static_assert(sizeof(VAPictureParameterBufferVP8) == 112 && sizeof(VAProbabilityDataBufferVP8) == 1072 &&
               sizeof(VAIQMatrixBufferVP8) == 64 && sizeof(VASliceParameterBufferVP8) == 72, "VP8 VLD layout");
_Static_assert(sizeof(VADecPictureParameterBufferVP9) == 92 && sizeof(VASliceParameterBufferVP9) == 316,
               "VP9 VLD layout");

_Static_assert(sizeof(VAPictureParameterBufferJPEGBaseline) == 1060 && sizeof(VAIQMatrixBufferJPEGBaseline) == 276 &&
               sizeof(VAHuffmanTableBufferJPEGBaseline) == 436 && sizeof(VASliceParameterBufferJPEGBaseline) == 56, "JPEG VLD layout");
_Static_assert(sizeof(VAPictureParameterBufferMPEG2) == 40 && sizeof(VAIQMatrixBufferMPEG2) == 288 &&
               sizeof(VASliceParameterBufferMPEG2) == 48, "MPEG-2 VLD layout");

static int buffer(Decoder *d, VABufferID *id, VABufferType type, size_t size, size_t count, const void *data) {
    return !d->vaCreateBuffer(d->dpy, d->context, type, (uint32_t)size, (uint32_t)count, (void *)data, id);
}

static int avc_buffers(Decoder *d, uint32_t slot, VABufferID *ids, const uint8_t *params, size_t size,
                       const uint8_t *matrix, size_t matrix_size, const uint8_t *slices, size_t bytes) {
    VAPictureParameterBufferH264 pic;
    const size_t unit = sizeof(VASliceParameterBufferH264);
    if (size != sizeof(pic) || matrix_size != sizeof(VAIQMatrixBufferH264) || bytes % unit || bytes / unit > 1024) return 0;
    memcpy(&pic, params, sizeof(pic));
    if (pic.CurrPic.picture_id != slot || !surface(d, &pic.CurrPic.picture_id)) return 0;
    for (unsigned i = 0; i < 16; i++) {
        if (!surface(d, &pic.ReferenceFrames[i].picture_id)) return 0;
    }
    if (!buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) ||
        !buffer(d, &ids[1], VAIQMatrixBufferType, matrix_size, 1, matrix)) return 0;
    VASliceParameterBufferH264 *parts = malloc(bytes);
    if (!parts) return 0;
    memcpy(parts, slices, bytes);
    int ok = 1;
    for (size_t i = 0; ok && i < bytes / unit; i++) {
        for (unsigned j = 0; j < 32; ++j) {
            if (!surface(d, &parts[i].RefPicList0[j].picture_id) || !surface(d, &parts[i].RefPicList1[j].picture_id)) {
                ok = 0;
                break;
            }
        }
    }
    if (ok) ok = buffer(d, &ids[2], VASliceParameterBufferType, unit, bytes / unit, parts);
    free(parts);
    return ok;
}

static int hevc_buffers(Decoder *d, uint32_t slot, VABufferID *ids, const uint8_t *params, size_t size,
                        const uint8_t *matrix, size_t matrix_size, const uint8_t *slices, size_t bytes) {
    VAPictureParameterBufferHEVC pic;
    const size_t unit = sizeof(VASliceParameterBufferHEVC);
    if (size < sizeof(pic) || size > sizeof(pic) + 65535 * 4 || (size - sizeof(pic)) % 4 ||
        (matrix_size && matrix_size != sizeof(VAIQMatrixBufferHEVC)) ||
        bytes % unit || bytes / unit > 4096) return 0;
    memcpy(&pic, params, sizeof(pic));
    if (pic.CurrPic.picture_id != slot || !surface(d, &pic.CurrPic.picture_id)) return 0;
    for (unsigned i = 0; i < 15; i++) {
        if (!surface(d, &pic.ReferenceFrames[i].picture_id)) return 0;
    }
    return (size == sizeof(pic) || buffer(d, &ids[4], VASubsetsParameterBufferType, size - sizeof(pic), 1, params + sizeof(pic))) &&
           buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           (!matrix_size || buffer(d, &ids[1], VAIQMatrixBufferType, matrix_size, 1, matrix)) &&
           buffer(d, &ids[2], VASliceParameterBufferType, unit, bytes / unit, slices);
}

static int jpeg_buffers(Decoder *d, VABufferID *ids, const uint8_t *params, size_t size,
                        const uint8_t *tables, size_t table_size, const uint8_t *control, size_t bytes, size_t length) {
    VAPictureParameterBufferJPEGBaseline pic;
    VASliceParameterBufferJPEGBaseline scan;
    const size_t quant = sizeof(VAIQMatrixBufferJPEGBaseline), codes = sizeof(VAHuffmanTableBufferJPEGBaseline);
    if (size != sizeof(pic) || table_size != quant + codes || bytes != sizeof(scan)) return 0;
    memcpy(&pic, params, size);
    memcpy(&scan, control, bytes);
    if (pic.picture_width != d->width || pic.picture_height != d->height || pic.num_components != 3 ||
        scan.num_components != 3 || scan.slice_data_size != length || scan.slice_data_offset || !scan.num_mcus) return 0;
    return buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           buffer(d, &ids[1], VAHuffmanTableBufferType, codes, 1, tables + quant) &&
           buffer(d, &ids[4], VAIQMatrixBufferType, quant, 1, tables) &&
           buffer(d, &ids[2], VASliceParameterBufferType, sizeof(scan), 1, &scan);
}

static int mpeg2_buffers(Decoder *d, VABufferID *ids, const uint8_t *params, size_t size,
                         const uint8_t *matrix, size_t matrix_size, const uint8_t *slices, size_t bytes) {
    VAPictureParameterBufferMPEG2 pic;
    const size_t unit = sizeof(VASliceParameterBufferMPEG2);
    if (size != sizeof(pic) || matrix_size != sizeof(VAIQMatrixBufferMPEG2) || bytes % unit || bytes / unit > 4096) return 0;
    memcpy(&pic, params, size);
    if (!surface(d, &pic.forward_reference_picture) || !surface(d, &pic.backward_reference_picture)) return 0;
    return buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           buffer(d, &ids[1], VAIQMatrixBufferType, matrix_size, 1, matrix) &&
           buffer(d, &ids[2], VASliceParameterBufferType, unit, bytes / unit, slices);
}

static int av1_buffers(Decoder *d, uint32_t slot, VABufferID *ids, const uint8_t *params, size_t size,
                       const uint8_t *slices, size_t bytes, size_t length) {
    VADecPictureParameterBufferAV1 pic;
    const size_t unit = sizeof(VASliceParameterBufferAV1);
    if (size != sizeof(pic) || bytes % unit || bytes / unit > 512) return 0;
    memcpy(&pic, params, size);
    if (pic.current_frame != slot || pic.current_display_picture >= d->count || pic.anchor_frames_num ||
        pic.anchor_frames_list || pic.pic_info_fields.bits.large_scale_tile ||
        pic.tile_cols > 64 || pic.tile_rows > 64 || bytes / unit != (size_t)pic.tile_cols * pic.tile_rows ||
        pic.frame_width_minus1 + 1u != d->width || pic.frame_height_minus1 + 1u != d->height ||
        !surface(d, &pic.current_frame) || !surface(d, &pic.current_display_picture)) return 0;
    for (int i = 0; i < 8; ++i) if (!surface(d, &pic.ref_frame_map[i])) return 0;
    for (size_t i = 0; i < bytes; i += unit) {
        VASliceParameterBufferAV1 tile;
        memcpy(&tile, slices + i, unit);
        if (!tile.slice_data_size || tile.slice_data_offset > length || tile.slice_data_size > length - tile.slice_data_offset ||
            tile.tile_column >= pic.tile_cols || tile.tile_row >= pic.tile_rows) return 0;
    }
    return buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           buffer(d, &ids[2], VASliceParameterBufferType, unit, bytes / unit, slices);
}

static int vp8_buffers(Decoder *d, VABufferID *ids, const uint8_t *params, size_t size, const uint8_t *matrix,
                       size_t matrix_size, const uint8_t *slices, size_t bytes, size_t length) {
    VAPictureParameterBufferVP8 pic;
    VASliceParameterBufferVP8 slice;
    if (size != sizeof(pic) + sizeof(VAProbabilityDataBufferVP8) || matrix_size != sizeof(VAIQMatrixBufferVP8) ||
        bytes != sizeof(slice)) return 0;
    memcpy(&pic, params, sizeof(pic));
    memcpy(&slice, slices, sizeof(slice));
    if (pic.frame_width != d->width || pic.frame_height != d->height || slice.slice_data_size != length ||
        slice.slice_data_offset || slice.macroblock_offset > 8 * length || slice.num_of_partitions < 2 ||
        slice.num_of_partitions > 9 || !surface(d, &pic.last_ref_frame) || !surface(d, &pic.golden_ref_frame) ||
        !surface(d, &pic.alt_ref_frame)) return 0;
    return buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           buffer(d, &ids[1], VAProbabilityBufferType, sizeof(VAProbabilityDataBufferVP8), 1, params + sizeof(pic)) &&
           buffer(d, &ids[4], VAIQMatrixBufferType, matrix_size, 1, matrix) &&
           buffer(d, &ids[2], VASliceParameterBufferType, sizeof(slice), 1, &slice);
}

static int vp9_buffers(Decoder *d, VABufferID *ids, const uint8_t *params, size_t size,
                       const uint8_t *slices, size_t bytes, size_t length) {
    VADecPictureParameterBufferVP9 pic;
    VASliceParameterBufferVP9 slice;
    if (size != sizeof(pic) || bytes != sizeof(slice)) return 0;
    memcpy(&pic, params, size);
    memcpy(&slice, slices, bytes);
    if (slice.slice_data_size != length || slice.slice_data_offset || pic.frame_width != d->width ||
        pic.frame_height != d->height || pic.bit_depth != d->depth) return 0;
    for (unsigned i = 0; i < 8; ++i) if (!surface(d, &pic.reference_frames[i])) return 0;
    return buffer(d, &ids[0], VAPictureParameterBufferType, sizeof(pic), 1, &pic) &&
           buffer(d, &ids[2], VASliceParameterBufferType, sizeof(slice), 1, &slice);
}

int lumen_video_submit(uintptr_t handle, uint32_t slot, const uint8_t *params, size_t size,
                       const uint8_t *matrix, size_t matrix_size, const uint8_t *slices, size_t control_size,
                       const uint8_t *data, size_t length) {
    Decoder *d = (Decoder *)handle;
    if (!d || slot >= d->count || !control_size || !length || length > 16 * 1024 * 1024) return 0;
    VABufferID ids[5] = {VA_INVALID_ID, VA_INVALID_ID, VA_INVALID_ID, VA_INVALID_ID, VA_INVALID_ID};
    int ok = 0;
    if (d->codec == AVC) ok = avc_buffers(d, slot, ids, params, size, matrix, matrix_size, slices, control_size);
    if (d->codec == HEVC) ok = hevc_buffers(d, slot, ids, params, size, matrix, matrix_size, slices, control_size);
    if (d->codec == JPEG) ok = jpeg_buffers(d, ids, params, size, matrix, matrix_size, slices, control_size, length);
    if (d->codec == MPEG2) ok = mpeg2_buffers(d, ids, params, size, matrix, matrix_size, slices, control_size);
    if (d->codec == AV1 && !matrix_size) ok = av1_buffers(d, slot, ids, params, size, slices, control_size, length);
    if (d->codec == VP8) ok = vp8_buffers(d, ids, params, size, matrix, matrix_size, slices, control_size, length);
    if (d->codec == VP9 && !matrix_size) ok = vp9_buffers(d, ids, params, size, slices, control_size, length);
    if (ok && buffer(d, &ids[3], VASliceDataBufferType, length, 1, data)) {
        VABufferID render[5];
        int n = 0;
        const int order[] = {0, 1, 4, 2, 3};
        for (int i = 0; i < 5; i++) if (ids[order[i]] != VA_INVALID_ID) render[n++] = ids[order[i]];
        ok = submit(d, d->context, d->frames[slot], render, n);
    } else ok = 0;
    for (int i = 0; i < 5; i++) if (ids[i] != VA_INVALID_ID) d->vaDestroyBuffer(d->dpy, ids[i]);
    return ok;
}

static int prepare_output(Decoder *d, uint32_t width, uint32_t height) {
    if (d->processing == VA_INVALID_ID) return 0;
    if (d->vpp != VA_INVALID_ID && d->output_width == width && d->output_height == height) return 1;
    clear_output(d);
    const uint32_t formats[] = {VA_FOURCC_RGBA, VA_FOURCC_BGRA};
    const uint32_t yuv = d->depth == 10 ? VA_FOURCC_P010 : VA_FOURCC_NV12;
    const uint32_t type = !d->plane_range ? VA_RT_FORMAT_RGB32 :
                          d->depth == 10 ? VA_RT_FORMAT_YUV420_10 : VA_RT_FORMAT_YUV420;
    for (unsigned i = 0; i < (d->plane_range ? 1u : 2u); i++) {
        const uint32_t fourcc = d->plane_range ? yuv : formats[i];
        VASurfaceAttrib fmt = {
            .type = VASurfaceAttribPixelFormat, .flags = VA_SURFACE_ATTRIB_SETTABLE,
            .value = {.type = VAGenericValueTypeInteger, .value.i = (int)fourcc}
        };
        VASurfaceID output = VA_INVALID_ID;
        if (d->vaCreateSurfaces(d->dpy, type, width, height, &output, 1, &fmt, 1)) continue;
        VAContextID vpp;
        if (!d->vaCreateContext(d->dpy, d->processing, (int)width, (int)height, VA_PROGRESSIVE, &output, 1, &vpp)) {
            d->vpp = vpp;
            d->output = output;
            d->fourcc = fourcc;
            d->output_width = width;
            d->output_height = height;
            return 1;
        }
        d->vaDestroySurfaces(d->dpy, &output, 1);
    }
    return 0;
}

static int copy_image(Decoder *d, const VAImage *image, VARectangle region, uint8_t *out) {
    size_t width = region.width, height = region.height;
    if (d->fourcc == VA_FOURCC_NV12 || d->fourcc == VA_FOURCC_P010) {
        size_t sample = d->depth == 10 ? 2 : 1, row = width * sample;
        size_t left = (size_t)region.x * sample, start[2];
        if (image->num_planes != 2 || image->format.fourcc != d->fourcc ||
            image->width < region.x + width || image->height < region.y + height) return 0;
        for (int i = 0; i < 2; ++i) {
            size_t pitch = image->pitches[i];
            start[i] = image->offsets[i] + pitch * (region.y >> i) + left;
            if (pitch < left + row || start[i] + pitch * ((height >> i) - 1) + row > image->data_size) return 0;
        }
        void *base = NULL;
        if (d->vaMapBuffer(d->dpy, image->buf, &base)) return 0;
        if (base) for (int i = 0; i < 2; ++i) {
            const uint8_t *src = (const uint8_t *)base + start[i];
            for (size_t y = 0; y < (height >> i); ++y) {
                memcpy(out, src + y * image->pitches[i], row);
                out += row;
            }
        }
        return !d->vaUnmapBuffer(d->dpy, image->buf) && base;
    }
    size_t pitch = image->pitches[0], start = image->offsets[0];
    if (image->num_planes != 1 || image->width < width || image->height < height || pitch < width * 4 ||
        start + pitch * (height-1) + width*4 > image->data_size) return 0;
    uint32_t fmt = image->format.fourcc;
    if (fmt != VA_FOURCC_RGBA && fmt != VA_FOURCC_BGRA && fmt != VA_FOURCC_RGBX && fmt != VA_FOURCC_BGRX) return 0;
    void *base = NULL;
    if (d->vaMapBuffer(d->dpy, image->buf, &base)) return 0;
    if (base) {
        for (size_t y = 0; y < height; y++) {
            const uint8_t *restrict row = (const uint8_t *)base + start + y * pitch;
            uint8_t *restrict dst = out + y * width * 4;
            if (fmt == VA_FOURCC_RGBA) memcpy(dst, row, width * 4);
            else if (fmt == VA_FOURCC_RGBX) {
                for (size_t i = 0; i < width * 4; i += 4) {
                    memcpy(dst + i, row + i, 3);
                    dst[i+3] = 255;
                }
            } else {
                for (size_t i = 0; i < width * 4; i += 4) {
                    dst[i] = row[i+2];
                    dst[i+1] = row[i+1];
                    dst[i+2] = row[i];
                    dst[i+3] = 255;
                }
            }
        }
    }
    return !d->vaUnmapBuffer(d->dpy, image->buf) && base;
}

static int download(Decoder *d, VASurfaceID source, VARectangle region, uint8_t *out) {
    VAStatus status = d->sync_surface ? d->sync_surface(d->dpy, source, 500000000) : VA_STATUS_ERROR_UNIMPLEMENTED;
    if (status == VA_STATUS_ERROR_UNIMPLEMENTED) status = d->vaSyncSurface(d->dpy, source);
    if (status) return 0;
    if (d->staging.image_id == VA_INVALID_ID) {
        VAImage image;
        if (!d->vaDeriveImage(d->dpy, source, &image)) {
            int ok = copy_image(d, &image, region, out);
            d->vaDestroyImage(d->dpy, image.image_id);
            if (ok) return 1;
        }
        uint32_t bits = d->fourcc == VA_FOURCC_NV12 ? 12 : d->fourcc == VA_FOURCC_P010 ? 24 : 32;
        VAImageFormat f = {.fourcc = d->fourcc, .byte_order = VA_LSB_FIRST, .bits_per_pixel = bits,
                           .depth = bits == 32 ? 32u : 0u};
        VAImage staging;
        if (d->vaCreateImage(d->dpy, &f, (int)d->output_width, (int)d->output_height, &staging)) return 0;
        d->staging = staging;
    }
    return !d->vaGetImage(d->dpy, source, 0, 0, d->output_width, d->output_height, d->staging.image_id) && copy_image(d, &d->staging, region, out);
}

int lumen_video_read(uintptr_t handle, uint32_t slot, uint32_t width, uint32_t height, uint32_t direct, uint8_t *out, size_t length) {
    Decoder *d = (Decoder *)handle;
    if (!d || !out || slot >= d->count || !width || !height || (width | height) & 1 ||
        width > d->crop.width || height > d->crop.height) return 0;
    size_t pixels = (size_t)width * height;
    if (direct) {
        if (width != d->crop.width || height != d->crop.height ||
            length != pixels * 3 / (d->depth == 10 ? 1 : 2)) return 0;
        if (d->vpp != VA_INVALID_ID) clear_output(d);
        d->fourcc = d->depth == 10 ? VA_FOURCC_P010 : VA_FOURCC_NV12;
        d->output_width = d->width;
        d->output_height = d->height;
        return download(d, d->frames[slot], d->crop, out);
    }
    size_t bytes = d->plane_range ? pixels * 3 / (d->depth == 10 ? 1 : 2) : pixels * 4;
    if (length != bytes || !prepare_output(d, width, height)) return 0;
    VARectangle rect = {0, 0, (uint16_t)width, (uint16_t)height};
    // Keep source primaries on both sides. A second gamut conversion changes SD colors on Mesa.
    VAProcColorStandardType colors = d->matrix == 6 ? VAProcColorStandardBT601 : VAProcColorStandardBT709;
    uint8_t range = d->plane_range == 2 ? VA_SOURCE_RANGE_FULL : VA_SOURCE_RANGE_REDUCED;
    VAProcPipelineParameterBuffer p = {
        .surface = d->frames[slot], .surface_region = &d->crop, .output_region = &rect,
        .surface_color_standard = colors, .output_color_standard = colors,
        .output_background_color = 0xff000000,
        .input_color_properties.color_range = range,
        .output_color_properties.color_range = d->plane_range ? range : VA_SOURCE_RANGE_FULL,
        .filter_flags = VA_FRAME_PICTURE | VA_FILTER_SCALING_DEFAULT
    };
    VABufferID process;
    if (d->vaCreateBuffer(d->dpy, d->vpp, VAProcPipelineParameterBufferType, sizeof(p), 1, &p, &process)) return 0;
    int ok = submit(d, d->vpp, d->output, &process, 1);
    d->vaDestroyBuffer(d->dpy, process);
    return ok && download(d, d->output, rect, out);
}
