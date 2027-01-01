#ifndef COBJMACROS
#define COBJMACROS
#endif
#define INITGUID
#include <windows.h>
#include <d3d9.h>
#include <d3d11_3.h>
#include <dxva.h>
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>

// The player serializes these packed SDK records without exposing COM pointers.
_Static_assert(sizeof(DXVA_PicParams_H264) == 1040 && offsetof(DXVA_PicParams_H264, RefFrameList) == 16, "AVC picture layout");
_Static_assert(sizeof(DXVA_Qmatrix_H264) == 224 && sizeof(DXVA_Slice_H264_Short) == 10, "AVC buffer layout");
_Static_assert(sizeof(DXVA_PicParams_HEVC) == 232 && offsetof(DXVA_PicParams_HEVC, RefPicList) == 124, "HEVC picture layout");
_Static_assert(sizeof(DXVA_Qmatrix_HEVC) == 1000 && sizeof(DXVA_Slice_HEVC_Short) == 10, "HEVC buffer layout");

_Static_assert(sizeof(DXVA_PicParams_AV1) == 912 && offsetof(DXVA_PicParams_AV1, frame_refs) == 288 &&
               offsetof(DXVA_PicParams_AV1, film_grain) == 746 && sizeof(DXVA_Tile_AV1) == 16, "AV1 buffer layout");
_Static_assert(sizeof(DXVA_PicParams_VP8) == 1168 && offsetof(DXVA_PicParams_VP8, CurrPic) == 12 &&
               offsetof(DXVA_PicParams_VP8, vp8_coef_update_probs) == 52, "VP8 buffer layout");
_Static_assert(sizeof(DXVA_PicParams_VP9) == 208 && offsetof(DXVA_PicParams_VP9, stVP9Segments) == 109 &&
               sizeof(DXVA_Slice_VPx_Short) == 10, "VP9 buffer layout");

_Static_assert(sizeof(DXVA_PictureParameters) == 44 && sizeof(DXVA_QmatrixData) == 516 && sizeof(DXVA_SliceInfo) == 22,
               "MPEG-2 buffer layout");

enum { MAX_SURFACES = 18, AVC = 0x61766331, HEVC = 0x68766331, AV1 = 0x61763031, VP8 = 0x76703038, VP9 = 0x76703039, MPEG2 = 0x6d703276 };

typedef struct {
    ID3D11Device *device;
    ID3D11DeviceContext *context;
    ID3D11DeviceContext3 *queue;
    HANDLE complete;
    ID3D11VideoDevice *video;
    ID3D11VideoContext *commands;
    ID3D11VideoDecoder *decoder;
    ID3D11Texture2D *pictures;
    ID3D11VideoDecoderOutputView *decode[MAX_SURFACES];
    ID3D11VideoProcessorInputView *input[MAX_SURFACES];
    ID3D11VideoProcessorEnumerator *formats;
    ID3D11VideoProcessor *processor;
    ID3D11Texture2D *processed, *staging;
    ID3D11VideoProcessorOutputView *output;
    UINT width, height, count, presented, codec, matrix;
    UINT transfer_w, transfer_h, plane_range;
    DXGI_FORMAT decode_format, transfer_format, staging_format;
    D3D11_BOX crop;
    BOOL bgra;
} Decoder;

#define RELEASE(ptr) do { if (ptr) (ptr)->lpVtbl->Release(ptr); } while (0)

void lumen_video_close(uintptr_t handle) {
    Decoder *h = (Decoder *)handle;
    if (!h) return;
    RELEASE(h->output);
    RELEASE(h->staging);
    RELEASE(h->processed);
    for (UINT i = 0; i < h->count; ++i) {
        RELEASE(h->input[i]);
        RELEASE(h->decode[i]);
    }
    RELEASE(h->processor);
    RELEASE(h->formats);
    RELEASE(h->pictures);
    RELEASE(h->decoder);
    RELEASE(h->commands);
    RELEASE(h->video);
    RELEASE(h->queue);
    RELEASE(h->context);
    RELEASE(h->device);
    if (h->complete) CloseHandle(h->complete);
    free(h);
}

static BOOL decoder(Decoder *h, IDXGIAdapter *adapter, const D3D11_VIDEO_DECODER_DESC *desc) {
    if (FAILED(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, NULL,
            D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT, NULL, 0,
            D3D11_SDK_VERSION, &h->device, NULL, &h->context)) ||
        FAILED(ID3D11Device_QueryInterface(h->device, &IID_ID3D11VideoDevice, (void **)&h->video)) ||
        FAILED(ID3D11DeviceContext_QueryInterface(h->context, &IID_ID3D11VideoContext, (void **)&h->commands))) return FALSE;

    UINT count = 0;
    if (FAILED(ID3D11VideoDevice_GetVideoDecoderConfigCount(h->video, desc, &count))) return FALSE;
    for (UINT i = 0; i < count; ++i) {
        D3D11_VIDEO_DECODER_CONFIG config;
        if (FAILED(ID3D11VideoDevice_GetVideoDecoderConfig(h->video, desc, i, &config)) ||
            config.ConfigBitstreamRaw != (h->codec == AVC ? 2u : 1u) || !IsEqualGUID(&config.guidConfigBitstreamEncryption, &DXVA_NoEncrypt) ||
            config.ConfigMinRenderTargetBuffCount > MAX_SURFACES) continue;
        if (SUCCEEDED(ID3D11VideoDevice_CreateVideoDecoder(h->video, desc, &config, &h->decoder))) {
            if (h->count < config.ConfigMinRenderTargetBuffCount) h->count = config.ConfigMinRenderTargetBuffCount;
            if (SUCCEEDED(ID3D11DeviceContext_QueryInterface(h->context, &IID_ID3D11DeviceContext3, (void **)&h->queue)))
                h->complete = CreateEventW(NULL, FALSE, FALSE, NULL);
            return TRUE;
        }
    }
    return FALSE;
}

static BOOL supports_rgba(ID3D11VideoProcessorEnumerator *formats, DXGI_FORMAT input, UINT matrix) {
    // An RGBA output view alone doesn't guarantee conversion from P010.
    ID3D11VideoProcessorEnumerator1 *conversions = NULL;
    if (SUCCEEDED(ID3D11VideoProcessorEnumerator_QueryInterface(formats,
            &IID_ID3D11VideoProcessorEnumerator1, (void **)&conversions))) {
        BOOL supported = FALSE;
        HRESULT hr = ID3D11VideoProcessorEnumerator1_CheckVideoProcessorFormatConversion(conversions,
            input, matrix == 1 ? DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P709 : DXGI_COLOR_SPACE_YCBCR_STUDIO_G22_LEFT_P601,
            DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709, &supported);
        RELEASE(conversions);
        if (SUCCEEDED(hr)) return supported;
    }
    UINT flags = 0;
    return SUCCEEDED(ID3D11VideoProcessorEnumerator_CheckVideoProcessorFormat(formats,
        DXGI_FORMAT_R8G8B8A8_UNORM, &flags)) && (flags & D3D11_VIDEO_PROCESSOR_FORMAT_SUPPORT_OUTPUT);
}

static BOOL surfaces(Decoder *h, const D3D11_VIDEO_DECODER_DESC *desc, UINT left, UINT top) {
    // Video drivers need aligned reference surfaces. Only display the conformance window.
    D3D11_TEXTURE2D_DESC texture = {
        .Width = (desc->SampleWidth + 127u) & ~127u, .Height = (desc->SampleHeight + 127u) & ~127u,
        .MipLevels = 1, .ArraySize = h->count, .Format = desc->OutputFormat, .SampleDesc = {1, 0},
        .Usage = D3D11_USAGE_DEFAULT, .BindFlags = D3D11_BIND_DECODER
    };
    if (FAILED(ID3D11Device_CreateTexture2D(h->device, &texture, NULL, &h->pictures))) return FALSE;
    for (UINT i = 0; i < h->count; ++i) {
        D3D11_VIDEO_DECODER_OUTPUT_VIEW_DESC out = {
            .DecodeProfile = desc->Guid, .ViewDimension = D3D11_VDOV_DIMENSION_TEXTURE2D, .Texture2D.ArraySlice = i
        };
        if (FAILED(ID3D11VideoDevice_CreateVideoDecoderOutputView(h->video, (ID3D11Resource *)h->pictures, &out, &h->decode[i]))) return FALSE;
    }
    h->crop = (D3D11_BOX){left, top, 0, left + h->width, top + h->height, 1};
    h->decode_format = h->transfer_format = desc->OutputFormat;
    D3D11_VIDEO_PROCESSOR_CONTENT_DESC content = {
        .InputFrameFormat = D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE, .InputFrameRate = {30, 1},
        .InputWidth = texture.Width, .InputHeight = texture.Height, .OutputFrameRate = {30, 1},
        .OutputWidth = h->width, .OutputHeight = h->height, .Usage = D3D11_VIDEO_USAGE_PLAYBACK_NORMAL
    };
    if (FAILED(ID3D11VideoDevice_CreateVideoProcessorEnumerator(h->video, &content, &h->formats)) ||
        FAILED(ID3D11VideoDevice_CreateVideoProcessor(h->video, h->formats, 0, &h->processor))) return TRUE;

    for (UINT i = 0; i < h->count; ++i) {
        D3D11_VIDEO_PROCESSOR_INPUT_VIEW_DESC in = {
            .ViewDimension = D3D11_VPIV_DIMENSION_TEXTURE2D, .Texture2D.ArraySlice = i
        };
        if (FAILED(ID3D11VideoDevice_CreateVideoProcessorInputView(h->video, (ID3D11Resource *)h->pictures, h->formats, &in, &h->input[i])))
            return TRUE;
    }

    if (!h->plane_range) {
        h->bgra = !supports_rgba(h->formats, desc->OutputFormat, h->matrix);
        h->transfer_format = h->bgra ? DXGI_FORMAT_B8G8R8A8_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
    }
    texture.Width = h->width;
    texture.Height = h->height;
    texture.ArraySize = 1;
    texture.Format = h->transfer_format;
    texture.BindFlags = D3D11_BIND_RENDER_TARGET;
    D3D11_VIDEO_PROCESSOR_OUTPUT_VIEW_DESC view = {.ViewDimension = D3D11_VPOV_DIMENSION_TEXTURE2D};
    if (FAILED(ID3D11Device_CreateTexture2D(h->device, &texture, NULL, &h->processed)) ||
        FAILED(ID3D11VideoDevice_CreateVideoProcessorOutputView(h->video, (ID3D11Resource *)h->processed,
            h->formats, &view, &h->output))) return TRUE;
    RECT crop = {(LONG)left, (LONG)top, (LONG)(left + h->width), (LONG)(top + h->height)};
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE input = {.YCbCr_Matrix = h->matrix != 6,
        .Nominal_Range = h->plane_range == 2 ? D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255 : D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_16_235};
    D3D11_VIDEO_PROCESSOR_COLOR_SPACE output = {.Nominal_Range = D3D11_VIDEO_PROCESSOR_NOMINAL_RANGE_0_255};
    ID3D11VideoContext_VideoProcessorSetStreamFrameFormat(h->commands, h->processor, 0, D3D11_VIDEO_FRAME_FORMAT_PROGRESSIVE);
    ID3D11VideoContext_VideoProcessorSetStreamAutoProcessingMode(h->commands, h->processor, 0, FALSE);
    ID3D11VideoContext_VideoProcessorSetStreamSourceRect(h->commands, h->processor, 0, TRUE, &crop);
    ID3D11VideoContext_VideoProcessorSetStreamColorSpace(h->commands, h->processor, 0, &input);
    ID3D11VideoContext_VideoProcessorSetOutputColorSpace(h->commands, h->processor, h->plane_range ? &input : &output);
    ID3D11VideoContext_VideoProcessorSetOutputAlphaFillMode(h->commands, h->processor, D3D11_VIDEO_PROCESSOR_ALPHA_FILL_MODE_OPAQUE, 0);
    return TRUE;
}

uintptr_t lumen_video_open(UINT codec, UINT profile, UINT matrix, UINT coded_w, UINT coded_h, UINT depth, UINT count, UINT left, UINT top, UINT width, UINT height, UINT plane_range) {
    (void)profile;
    if (codec != AVC && codec != HEVC && codec != AV1 && codec != VP8 && codec != VP9 && codec != MPEG2) return 0;
    if (((codec == AVC || codec == MPEG2 || codec == VP8) && depth != 8) || plane_range > 2 || (!plane_range && matrix != 1 && matrix != 6)) return 0;
    if (coded_w > 4096 || coded_h > 2304 || !width || !height || left >= coded_w || top >= coded_h ||
        width > coded_w - left || height > coded_h - top || (width | height | left | top) & 1 ||
        (depth != 8 && depth != 10) || !count || count > MAX_SURFACES) return 0;
    D3D11_VIDEO_DECODER_DESC desc = {
        .Guid = codec == AVC ? D3D11_DECODER_PROFILE_H264_VLD_NOFGT :
                codec == MPEG2 ? D3D11_DECODER_PROFILE_MPEG2_VLD :
                codec == AV1 ? DXVA_ModeAV1_VLD_Profile0 :
                codec == VP8 ? D3D11_DECODER_PROFILE_VP8_VLD :
                codec == VP9 ? (depth == 10 ? D3D11_DECODER_PROFILE_VP9_VLD_10BIT_PROFILE2 : D3D11_DECODER_PROFILE_VP9_VLD_PROFILE0) :
                depth == 10 ? D3D11_DECODER_PROFILE_HEVC_VLD_MAIN10 : D3D11_DECODER_PROFILE_HEVC_VLD_MAIN,
        .SampleWidth = coded_w, .SampleHeight = coded_h, .OutputFormat = depth == 10 ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12
    };
    IDXGIFactory1 *factory = NULL;
    if (FAILED(CreateDXGIFactory1(&IID_IDXGIFactory1, (void **)&factory))) return 0;
    Decoder *h = NULL;
    for (UINT i = 0; i < 16; ++i) {
        IDXGIAdapter1 *adapter = NULL;
        if (FAILED(IDXGIFactory1_EnumAdapters1(factory, i, &adapter))) break;
        DXGI_ADAPTER_DESC1 info;
        if (SUCCEEDED(IDXGIAdapter1_GetDesc1(adapter, &info)) && !(info.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
            h = calloc(1, sizeof(*h));
            if (h) {
                h->width = width;
                h->height = height;
                h->count = count;
                h->codec = codec;
                h->matrix = matrix;
                h->plane_range = plane_range;
                if (!decoder(h, (IDXGIAdapter *)adapter, &desc) || !surfaces(h, &desc, left, top)) {
                    lumen_video_close((uintptr_t)h);
                    h = NULL;
                }
            }
        }
        RELEASE(adapter);
        if (h) break;
    }
    RELEASE(factory);
    return (uintptr_t)h;
}

static BOOL upload(Decoder *h, D3D11_VIDEO_DECODER_BUFFER_DESC *desc, D3D11_VIDEO_DECODER_BUFFER_TYPE type,
                   const uint8_t *bytes, size_t length) {
    UINT capacity = 0;
    void *buffer = NULL;
    if (FAILED(ID3D11VideoContext_GetDecoderBuffer(h->commands, h->decoder, type, &capacity, &buffer))) return FALSE;
    BOOL valid = buffer && length <= capacity;
    if (valid) memcpy(buffer, bytes, length);
    desc->BufferType = type;
    desc->DataSize = (UINT)length;
    return SUCCEEDED(ID3D11VideoContext_ReleaseDecoderBuffer(h->commands, h->decoder, type)) && valid;
}

// Drain a full decode queue on the driver event, never spin on a busy GPU.
static BOOL drain(Decoder *h) {
    if (!h->complete) return FALSE;
    ID3D11DeviceContext3_Flush1(h->queue, D3D11_CONTEXT_TYPE_ALL, h->complete);
    return WaitForSingleObject(h->complete, 250) == WAIT_OBJECT_0;
}

int lumen_video_submit(uintptr_t handle, UINT slot, const uint8_t *params, size_t size, const uint8_t *matrix, size_t matrix_size,
                      const uint8_t *slices, size_t control_size, const uint8_t *data, size_t length) {
    Decoder *h = (Decoder *)handle;
    if (!h || slot >= h->count || !control_size || !length || (length & 127)) return 0;
    const size_t unit = h->codec == MPEG2 ? sizeof(DXVA_SliceInfo) :
                        h->codec == AV1 ? sizeof(DXVA_Tile_AV1) : sizeof(DXVA_Slice_HEVC_Short);
    if (control_size % unit || control_size / unit > 4096) return 0;
    if (h->codec == MPEG2) {
        if (size != sizeof(DXVA_PictureParameters) || params[0] != slot || params[1] ||
            matrix_size != sizeof(DXVA_QmatrixData)) return 0;
    } else if (h->codec == AVC) {
        if (size != sizeof(DXVA_PicParams_H264) || params[offsetof(DXVA_PicParams_H264, CurrPic)] != slot ||
            matrix_size != sizeof(DXVA_Qmatrix_H264)) return 0;
    } else if (h->codec == AV1) {
        if (size != sizeof(DXVA_PicParams_AV1) || params[offsetof(DXVA_PicParams_AV1, CurrPicTextureIndex)] != slot ||
            matrix_size || control_size / unit > 512) return 0;
        for (size_t i = 0; i < control_size; i += unit) {
            DXVA_Tile_AV1 tile;
            memcpy(&tile, slices + i, unit);
            if (!tile.DataSize || tile.DataOffset > length || tile.DataSize > length - tile.DataOffset) return 0;
        }
    } else if (h->codec == VP8) {
        if (size != sizeof(DXVA_PicParams_VP8) || params[offsetof(DXVA_PicParams_VP8, CurrPic)] != slot ||
            matrix_size || control_size != sizeof(DXVA_Slice_VPx_Short)) return 0;
    } else if (h->codec == VP9) {
        if (size != sizeof(DXVA_PicParams_VP9) || params[0] != slot || matrix_size || control_size != sizeof(DXVA_Slice_VPx_Short))
            return 0;
    } else if (size != sizeof(DXVA_PicParams_HEVC) || params[offsetof(DXVA_PicParams_HEVC, CurrPic)] != slot ||
               (matrix_size && matrix_size != sizeof(DXVA_Qmatrix_HEVC))) return 0;
    HRESULT hr = ID3D11VideoContext_DecoderBeginFrame(h->commands, h->decoder, h->decode[slot], 0, NULL);
    if ((hr == E_PENDING || hr == D3DERR_WASSTILLDRAWING || hr == DXGI_ERROR_WAS_STILL_DRAWING) && drain(h))
        hr = ID3D11VideoContext_DecoderBeginFrame(h->commands, h->decoder, h->decode[slot], 0, NULL);
    if (FAILED(hr)) return 0;
    D3D11_VIDEO_DECODER_BUFFER_DESC buffers[4] = {0};
    UINT n = 0;
    BOOL ok = upload(h, &buffers[n++], D3D11_VIDEO_DECODER_BUFFER_PICTURE_PARAMETERS, params, size) &&
        (!matrix_size || upload(h, &buffers[n++], D3D11_VIDEO_DECODER_BUFFER_INVERSE_QUANTIZATION_MATRIX, matrix, matrix_size)) &&
        upload(h, &buffers[n++], D3D11_VIDEO_DECODER_BUFFER_BITSTREAM, data, length) &&
        upload(h, &buffers[n++], D3D11_VIDEO_DECODER_BUFFER_SLICE_CONTROL, slices, control_size);
    if (ok) ok = SUCCEEDED(ID3D11VideoContext_SubmitDecoderBuffers(h->commands, h->decoder, n, buffers));
    return SUCCEEDED(ID3D11VideoContext_DecoderEndFrame(h->commands, h->decoder)) && ok;
}

// Some video processors expose only BGRA. Swap the outer colors in packed pixels
// so the compiler can vectorize the copy even with an unaligned destination.
static void copy_bgra(uint8_t *restrict dst, const uint8_t *restrict src, size_t row) {
    for (size_t i = 0; i < row; i += 4) {
        uint32_t pixel;
        memcpy(&pixel, src + i, sizeof(pixel));
        pixel = 0xff000000u | (pixel & 0x0000ff00u) | ((pixel & 255u) << 16) | ((pixel >> 16) & 255u);
        memcpy(dst + i, &pixel, sizeof(pixel));
    }
}

// Keep the full-size decoder and processor views across resizes. Only the displayed
// rectangle is copied into CPU-visible memory.
static BOOL transfer_size(Decoder *h, UINT width, UINT height, DXGI_FORMAT format) {
    if (width == h->transfer_w && height == h->transfer_h && format == h->staging_format) return TRUE;
    D3D11_TEXTURE2D_DESC desc = {
        .Width = width, .Height = height, .MipLevels = 1, .ArraySize = 1, .SampleDesc = {1, 0},
        .Format = format,
        .Usage = D3D11_USAGE_STAGING, .CPUAccessFlags = D3D11_CPU_ACCESS_READ
    };
    ID3D11Texture2D *staging = NULL;
    if (FAILED(ID3D11Device_CreateTexture2D(h->device, &desc, NULL, &staging))) return FALSE;
    RELEASE(h->staging);
    h->staging = staging;
    h->staging_format = format;
    h->transfer_w = width;
    h->transfer_h = height;
    if (!h->output) return TRUE;
    RECT target = {0, 0, (LONG)width, (LONG)height};
    ID3D11VideoContext_VideoProcessorSetStreamDestRect(h->commands, h->processor, 0, TRUE, &target);
    ID3D11VideoContext_VideoProcessorSetOutputTargetRect(h->commands, h->processor, TRUE, &target);
    return TRUE;
}

int lumen_video_read(uintptr_t handle, UINT slot, UINT width, UINT height, UINT direct, uint8_t *out, size_t length) {
    Decoder *h = (Decoder *)handle;
    if (!h || slot >= h->count || !width || !height || width > h->width || height > h->height ||
        (width | height) & 1 || !out) return 0;
    BOOL native = width == h->width && height == h->height;
    if (direct && !native) return 0;
    BOOL planes = direct || h->plane_range;
    BOOL bgra = !planes && h->bgra;
    DXGI_FORMAT format = planes ? h->decode_format : h->transfer_format;
    size_t row = planes ? width * (format == DXGI_FORMAT_P010 ? 2u : 1u) : width * 4u;
    size_t rows = planes ? height + height / 2 : height;
    if (length != row * rows || (!h->output && !(planes && native)) || !transfer_size(h, width, height, format)) return 0;
    if (planes && native) {
        // Direct readback also works on decoders without a P010 video processor output.
        ID3D11DeviceContext_CopySubresourceRegion(h->context, (ID3D11Resource *)h->staging, 0, 0, 0, 0,
                (ID3D11Resource *)h->pictures, slot, &h->crop);
    } else {
        D3D11_VIDEO_PROCESSOR_STREAM stream = {.Enable = TRUE, .pInputSurface = h->input[slot]};
        if (FAILED(ID3D11VideoContext_VideoProcessorBlt(h->commands, h->processor, h->output, h->presented++, 1, &stream))) return 0;
        const D3D11_BOX box = {0, 0, 0, width, height, 1};
        ID3D11DeviceContext_CopySubresourceRegion(h->context, (ID3D11Resource *)h->staging, 0, 0, 0, 0,
                (ID3D11Resource *)h->processed, 0, &box);
    }
    if (h->complete && !drain(h)) return 0;
    D3D11_MAPPED_SUBRESOURCE mapped;
    if (FAILED(ID3D11DeviceContext_Map(h->context, (ID3D11Resource *)h->staging, 0, D3D11_MAP_READ, 0, &mapped))) return 0;
    BOOL ok = mapped.pData && mapped.RowPitch >= row;
    if (ok && !bgra && mapped.RowPitch == row) memcpy(out, mapped.pData, length);
    else if (ok) {
        for (UINT y = 0; y < rows; ++y) {
            const uint8_t *src = (const uint8_t *)mapped.pData + (size_t)y * mapped.RowPitch;
            if (bgra) copy_bgra(out, src, row);
            else memcpy(out, src, row);
            out += row;
        }
    }
    ID3D11DeviceContext_Unmap(h->context, (ID3D11Resource *)h->staging, 0);
    return ok;
}
