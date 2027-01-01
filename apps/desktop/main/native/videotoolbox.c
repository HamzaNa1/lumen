#include <CoreMedia/CoreMedia.h>
#include <CoreVideo/CoreVideo.h>
#include <VideoToolbox/VideoToolbox.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#if defined(__aarch64__)
#include <arm_neon.h>
#endif

enum { AVC = 0x61766331, HEVC = 0x68766331, VP9 = 0x76703039, AV1 = 0x61763031, MAX_SURFACES = 18 };

typedef struct {
    CMVideoCodecType codec;
    CMVideoFormatDescriptionRef description;
    VTDecompressionSessionRef decoder;
    VTPixelTransferSessionRef transfer;
    CVPixelBufferRef pictures[MAX_SURFACES], scaled;
    uint32_t width, height, count, matrix, depth;
    OSType planes;
    int64_t sequence;
} Decoder;

static CFDictionaryRef property(CFStringRef key, CFTypeRef value) {
    const void *keys[] = {key}, *values[] = {value};
    return CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
}

void lumen_video_close(uintptr_t handle) {
    Decoder *d = (Decoder *)handle;
    if (!d) return;
    if (d->decoder) {
        VTDecompressionSessionInvalidate(d->decoder);
        CFRelease(d->decoder);
    }
    if (d->transfer) {
        VTPixelTransferSessionInvalidate(d->transfer);
        CFRelease(d->transfer);
    }
    if (d->description) CFRelease(d->description);
    for (uint32_t i = 0; i < d->count; i++) CVPixelBufferRelease(d->pictures[i]);
    CVPixelBufferRelease(d->scaled);
    free(d);
}

uintptr_t lumen_video_open(uint32_t codec, uint32_t profile, uint32_t matrix, uint32_t coded_w, uint32_t coded_h,
                           uint32_t depth, uint32_t count, uint32_t left, uint32_t top, uint32_t width, uint32_t height, uint32_t plane_range) {
    (void)profile;
    if (coded_w > 4096 || coded_h > 2304 || !width || !height || left >= coded_w || top >= coded_h ||
        width > coded_w - left || height > coded_h - top || (width | height) & 1 ||
        (depth != 8 && depth != 10 && depth != 12) || !count || count > MAX_SURFACES ||
        plane_range > 2 || (plane_range ? depth > 10 : (matrix != 1 && matrix != 6))) return 0;
    if (codec == VP9 || codec == AV1) {
        if (__builtin_available(macOS 11.0, *)) VTRegisterSupplementalVideoDecoderIfAvailable(codec);
    }
    if (!VTIsHardwareDecodeSupported(codec)) return 0;
    Decoder *d = calloc(1, sizeof(*d));
    if (!d) return 0;
    d->codec = codec;
    d->width = width;
    d->height = height;
    d->count = count;
    d->matrix = matrix;
    d->depth = depth;
    if (plane_range && depth == 10)
        d->planes = plane_range == 2 ? kCVPixelFormatType_420YpCbCr10BiPlanarFullRange : kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange;
    else if (plane_range)
        d->planes = plane_range == 2 ? kCVPixelFormatType_420YpCbCr8BiPlanarFullRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    return (uintptr_t)d;
}

static int description(Decoder *d, const uint8_t *config, size_t size) {
    if (size > 1024 * 1024) return 0;
    if (d->codec == AVC || d->codec == HEVC) {
        const uint8_t *sets[3] = {0};
        size_t lengths[3] = {0};
        size_t at = 0;
        while (at < size) {
            if (size - at < 4) return 0;
            uint32_t n;
            memcpy(&n, config + at, 4);
            n = CFSwapInt32BigToHost(n);
            at += 4;
            if (n < 2 || n > size - at) return 0;
            int k = d->codec == AVC ? (config[at] & 31) - 7 : ((config[at] >> 1) & 63) - 32;
            if (k < 0 || k >= (d->codec == AVC ? 2 : 3)) return 0;
            sets[k] = config + at;
            lengths[k] = n;
            at += n;
        }
        if (!sets[0] || !sets[1]) return 0;
        if (d->codec == AVC)
            return CMVideoFormatDescriptionCreateFromH264ParameterSets(NULL, 2, sets, lengths, 4, &d->description) == noErr;
        return sets[2] && CMVideoFormatDescriptionCreateFromHEVCParameterSets(NULL, 3, sets, lengths, 4, NULL, &d->description) == noErr;
    }
    CFDictionaryRef extensions = NULL;
    if (d->codec == VP9 || d->codec == AV1) {
        if (!size) return 0;
        CFDataRef record = CFDataCreate(NULL, config, (CFIndex)size);
        if (!record) return 0;
        CFDictionaryRef atoms = property(d->codec == VP9 ? CFSTR("vpcC") : CFSTR("av1C"), record);
        CFRelease(record);
        if (!atoms) return 0;
        extensions = property(kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms, atoms);
        CFRelease(atoms);
        if (!extensions) return 0;
    }
    OSStatus status = CMVideoFormatDescriptionCreate(NULL, d->codec, (int32_t)d->width, (int32_t)d->height,
                                                     extensions, &d->description);
    if (extensions) CFRelease(extensions);
    return status == noErr;
}

static void output(void *opaque, void *target, OSStatus status, VTDecodeInfoFlags flags,
                   CVImageBufferRef frame, CMTime pts, CMTime duration) {
    (void)pts;
    (void)duration;
    Decoder *d = opaque;
    CVPixelBufferRef *slot = target;
    if (status != noErr || (flags & kVTDecodeInfo_FrameDropped) || !frame || !slot ||
        CVPixelBufferGetWidth(frame) != d->width || CVPixelBufferGetHeight(frame) != d->height) return;
    CVPixelBufferRelease(*slot);
    *slot = CVPixelBufferRetain(frame);
}

static int start(Decoder *d, const uint8_t *config, size_t size) {
    if (!description(d, config, size)) return 0;
    CMVideoDimensions dim = CMVideoFormatDescriptionGetDimensions(d->description);
    if (dim.width <= 0 || dim.height <= 0 || dim.width > 4096 || dim.height > 2304) return 0;
    CFDictionaryRef required = property(kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder, kCFBooleanTrue);
    if (!required) return 0;
    VTDecompressionOutputCallbackRecord callback = {output, d};
    CFDictionaryRef output_format = NULL;
    if (d->planes || (d->depth == 10 && (d->codec == HEVC || d->codec == VP9 || d->codec == AV1))) {
        int32_t format = d->planes ? (int32_t)d->planes : kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange;
        CFNumberRef value = CFNumberCreate(NULL, kCFNumberSInt32Type, &format);
        if (value) {
            output_format = property(kCVPixelBufferPixelFormatTypeKey, value);
            CFRelease(value);
        }
        if (!output_format) {
            CFRelease(required);
            return 0;
        }
    }
    OSStatus status = VTDecompressionSessionCreate(NULL, d->description, required, output_format, &callback, &d->decoder);
    if (output_format) CFRelease(output_format);
    CFRelease(required);
    if (status != noErr) return 0;
    CFTypeRef active = NULL;
    status = VTSessionCopyProperty(d->decoder, kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder, NULL, &active);
    int ok = status == noErr && active && CFEqual(active, kCFBooleanTrue);
    if (active) CFRelease(active);
    // The JPEG decoder can omit the status property even on a hardware-required session.
    if (!ok && !(d->codec == kCMVideoCodecType_JPEG && status == kVTPropertyNotSupportedErr)) return 0;
    VTPixelTransferSessionRef transfer = NULL;
    if (VTPixelTransferSessionCreate(NULL, &transfer) == noErr) d->transfer = transfer;
    return 1;
}

int lumen_video_submit(uintptr_t handle, uint32_t slot, const uint8_t *config, size_t size,
                       const uint8_t *matrix, size_t matrix_size, const uint8_t *slices, size_t control_size,
                       const uint8_t *data, size_t length) {
    (void)matrix;
    (void)slices;
    Decoder *d = (Decoder *)handle;
    if (!d || slot >= d->count || matrix_size || control_size || !length || length > 16 * 1024 * 1024) return 0;
    if (!d->decoder && !start(d, config, size)) return -1;
    CMBlockBufferRef block = NULL;
    CMSampleBufferRef sample = NULL;
    OSStatus status = CMBlockBufferCreateWithMemoryBlock(NULL, NULL, length, kCFAllocatorDefault, NULL, 0,
                                                        length, kCMBlockBufferAssureMemoryNowFlag, &block);
    if (status != noErr) return 0;
    status = CMBlockBufferReplaceDataBytes(data, block, 0, length);
    CMSampleTimingInfo timing = {kCMTimeInvalid, CMTimeMake(d->sequence++, 1), kCMTimeInvalid};
    if (status == noErr)
        status = CMSampleBufferCreateReady(NULL, block, d->description, 1, 1, &timing, 1, &length, &sample);
    CFRelease(block);
    if (status != noErr) return 0;
    CVPixelBufferRelease(d->pictures[slot]);
    d->pictures[slot] = NULL;
    // No temporal processing or async flag. Blood already orders the output by presentation time.
    VTDecodeInfoFlags info = 0;
    status = VTDecompressionSessionDecodeFrame(d->decoder, sample, 0, &d->pictures[slot], &info);
    CFRelease(sample);
    if (status == noErr && (info & kVTDecodeInfo_Asynchronous))
        status = VTDecompressionSessionWaitForAsynchronousFrames(d->decoder);
    return status == noErr && d->pictures[slot] != NULL;
}

static void copy_rgba(uint8_t *restrict out, const uint8_t *restrict row, size_t width) {
    size_t i = 0;
#if defined(__aarch64__)
    for (; i + 16 <= width; i += 16) {
        uint8x16x4_t p = vld4q_u8(row + i * 4);
        uint8x16_t b = p.val[0];
        p.val[0] = p.val[2];
        p.val[2] = b;
        p.val[3] = vdupq_n_u8(255);
        vst4q_u8(out + i * 4, p);
    }
#endif
    for (; i < width; i++) {
        out[i*4] = row[i*4+2];
        out[i*4+1] = row[i*4+1];
        out[i*4+2] = row[i*4];
        out[i*4+3] = 255;
    }
}

int lumen_video_read(uintptr_t handle, uint32_t slot, uint32_t width, uint32_t height, uint32_t native, uint8_t *out, size_t length) {
    Decoder *d = (Decoder *)handle;
    if (!d || !out || slot >= d->count || !d->pictures[slot] || !width || !height ||
        width > d->width || height > d->height || (width | height) & 1) return 0;
    OSType planes = d->planes;
    if (native) {
        if (width != d->width || height != d->height || d->depth > 10) return 0;
        if (!planes) planes = d->depth == 10 ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange :
                                               kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    }
    size_t row = planes ? width * (d->depth == 10 ? 2 : 1) : width * 4;
    if (length != row * (planes ? height + height / 2 : height)) return 0;
    CVPixelBufferRef source = d->pictures[slot];
    int direct = planes && width == d->width && height == d->height;
    if (!direct && !d->transfer) return 0;
    if (planes && CVPixelBufferGetPixelFormatType(source) != planes) return 0;
    if (!direct && (!d->scaled || CVPixelBufferGetWidth(d->scaled) != width || CVPixelBufferGetHeight(d->scaled) != height)) {
        CVPixelBufferRelease(d->scaled);
        d->scaled = NULL;
        CFDictionaryRef empty = CFDictionaryCreate(NULL, NULL, NULL, 0, &kCFTypeDictionaryKeyCallBacks,
                                                &kCFTypeDictionaryValueCallBacks);
        if (!empty) return 0;
        CFDictionaryRef props = property(kCVPixelBufferIOSurfacePropertiesKey, empty);
        CFRelease(empty);
        if (!props) return 0;
        CVReturn status = CVPixelBufferCreate(NULL, width, height, planes ? planes : kCVPixelFormatType_32BGRA, props, &d->scaled);
        CFRelease(props);
        if (status != kCVReturnSuccess) return 0;
    }
    if (!planes) {
        CVBufferSetAttachment(source, kCVImageBufferYCbCrMatrixKey,
                              d->matrix == 1 ? kCVImageBufferYCbCrMatrix_ITU_R_709_2 : kCVImageBufferYCbCrMatrix_ITU_R_601_4,
                              kCVAttachmentMode_ShouldPropagate);
    }
    CVPixelBufferRef result = direct ? source : d->scaled;
    if ((!direct && VTPixelTransferSessionTransferImage(d->transfer, source, result) != noErr) ||
        CVPixelBufferLockBaseAddress(result, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return 0;
    int ok = 1;
    if (planes) {
        ok = CVPixelBufferGetPlaneCount(result) == 2;
        for (size_t i = 0; ok && i < 2; ++i) {
            const uint8_t *pixels = CVPixelBufferGetBaseAddressOfPlane(result, i);
            size_t stride = CVPixelBufferGetBytesPerRowOfPlane(result, i);
            ok = pixels && stride >= row && CVPixelBufferGetHeightOfPlane(result, i) >= (height >> i);
            if (ok) for (size_t y = 0; y < (height >> i); ++y) {
                memcpy(out, pixels + y * stride, row);
                out += row;
            }
        }
    } else {
        const uint8_t *pixels = CVPixelBufferGetBaseAddress(result);
        size_t stride = CVPixelBufferGetBytesPerRow(result);
        ok = pixels && stride >= row;
        if (ok) for (size_t y = 0; y < height; y++) copy_rgba(out + y * row, pixels + y * stride, width);
    }
    CVPixelBufferUnlockBaseAddress(result, kCVPixelBufferLock_ReadOnly);
    if (ok) {
        CVPixelBufferRelease(source);
        d->pictures[slot] = NULL;
    }
    return ok;
}
