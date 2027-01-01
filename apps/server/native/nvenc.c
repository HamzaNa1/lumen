#include "video.h"
#include <dlfcn.h>
#include <nvEncodeAPI.h>

// NVENC requires four buffer pairs plus one per B-frame, even for synchronous encoding.
enum { NV_BUFFERS = 4 };

typedef struct {
    VideoDevice base;
    void *lib, *cuda, *context, *session;
    int (*destroy_context)(void *);
    NV_ENCODE_API_FUNCTION_LIST api;
    int initialized;
    NV_ENC_INPUT_PTR input[NV_BUFFERS];
    NV_ENC_OUTPUT_PTR output[NV_BUFFERS], submitted;
} Nv;

static void nv_close(VideoDevice *device) {
    Nv *n = (Nv *)device;
    if (n->session) {
        if (n->initialized) {
            NV_ENC_PIC_PARAMS eos = { .version = NV_ENC_PIC_PARAMS_VER, .encodePicFlags = NV_ENC_PIC_FLAG_EOS };
            n->api.nvEncEncodePicture(n->session, &eos);
        }
        for (unsigned i = 0; i < NV_BUFFERS; ++i) {
            if (n->output[i]) n->api.nvEncDestroyBitstreamBuffer(n->session, n->output[i]);
            if (n->input[i]) n->api.nvEncDestroyInputBuffer(n->session, n->input[i]);
        }
        n->api.nvEncDestroyEncoder(n->session);
    }
    if (n->context) n->destroy_context(n->context);
    if (n->lib) dlclose(n->lib);
    if (n->cuda) dlclose(n->cuda);
    free(n);
}

static int nv_submit(VideoDevice *device, uint32_t frame, const uint8_t *src,
                     const uint8_t *sps, size_t sps_len, const uint8_t *pps, size_t pps_len) {
    (void)sps; (void)sps_len; (void)pps; (void)pps_len;
    Nv *n = (Nv *)device;
    const VideoConfig *c = &device->config;
    const unsigned slot = frame % NV_BUFFERS;
    NV_ENC_INPUT_PTR input = n->input[slot];
    NV_ENC_OUTPUT_PTR output = n->output[slot];
    NV_ENC_LOCK_INPUT_BUFFER lock = { .version = NV_ENC_LOCK_INPUT_BUFFER_VER, .inputBuffer = input };
    if (n->api.nvEncLockInputBuffer(n->session, &lock)) return -1;
    uint8_t *y = lock.bufferDataPtr;
    int valid = y && lock.pitch >= c->width;
    if (valid) upload_nv12(c, src, y, lock.pitch, y + (size_t)lock.pitch * c->height, lock.pitch);
    if (n->api.nvEncUnlockInputBuffer(n->session, input) || !valid) return -1;

    NV_ENC_PIC_PARAMS pic = {
        .version = NV_ENC_PIC_PARAMS_VER, .inputWidth = c->width, .inputHeight = c->height,
        .inputPitch = lock.pitch, .frameIdx = frame, .inputTimeStamp = frame, .inputDuration = 1,
        .inputBuffer = input, .outputBitstream = output,
        .bufferFmt = NV_ENC_BUFFER_FORMAT_NV12, .pictureStruct = NV_ENC_PIC_STRUCT_FRAME
    };
    if (frame % c->gop == 0)
        pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    if (n->api.nvEncEncodePicture(n->session, &pic)) return -1;
    n->submitted = output;
    return 0;
}

static int nv_receive(VideoDevice *device, uint8_t *out, size_t cap) {
    Nv *n = (Nv *)device;
    NV_ENC_LOCK_BITSTREAM data = { .version = NV_ENC_LOCK_BITSTREAM_VER, .outputBitstream = n->submitted };
    if (n->api.nvEncLockBitstream(n->session, &data)) return -1;
    size_t bytes = data.bitstreamSizeInBytes;
    int valid = data.bitstreamBufferPtr && bytes && bytes <= cap;
    if (valid) memcpy(out, data.bitstreamBufferPtr, bytes);
    if (n->api.nvEncUnlockBitstream(n->session, n->submitted) || !valid) return -1;
    return (int)bytes;
}

static int nv_accepts_nv12(Nv *n) {
    NV_ENC_BUFFER_FORMAT formats[64];
    uint32_t count = 0, used = 0;
    if (n->api.nvEncGetInputFormatCount(n->session, NV_ENC_CODEC_H264_GUID, &count) ||
        !count || count > sizeof(formats) / sizeof(*formats) ||
        n->api.nvEncGetInputFormats(n->session, NV_ENC_CODEC_H264_GUID, formats, count, &used) ||
        used > count) return 0;
    for (uint32_t i = 0; i < used; ++i) if (formats[i] == NV_ENC_BUFFER_FORMAT_NV12) return 1;
    return 0;
}

static int nv_configure(Nv *n) {
    if (!nv_accepts_nv12(n)) return 0;
    const VideoConfig *c = &n->base.config;
    NV_ENC_PRESET_CONFIG preset = {
        .version = NV_ENC_PRESET_CONFIG_VER, .presetCfg.version = NV_ENC_CONFIG_VER
    };
    if (n->api.nvEncGetEncodePresetConfigEx(n->session, NV_ENC_CODEC_H264_GUID, NV_ENC_PRESET_P4_GUID,
                                            NV_ENC_TUNING_INFO_LOW_LATENCY, &preset)) return 0;
    NV_ENC_CONFIG *cfg = &preset.presetCfg;
    cfg->profileGUID = c->main_profile ? NV_ENC_H264_PROFILE_MAIN_GUID : NV_ENC_H264_PROFILE_BASELINE_GUID;
    cfg->gopLength = c->gop;
    cfg->frameIntervalP = 1;
    cfg->frameFieldMode = NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME;
    cfg->rcParams.rateControlMode = NV_ENC_PARAMS_RC_VBR;
    cfg->rcParams.targetQuality = 25;
    cfg->rcParams.averageBitRate = c->bitrate * 7 / 10;
    cfg->rcParams.maxBitRate = c->bitrate;
    cfg->rcParams.vbvBufferSize = c->bitrate * 2;
    cfg->rcParams.vbvInitialDelay = c->bitrate;
    cfg->rcParams.zeroReorderDelay = 1;
    cfg->rcParams.enableLookahead = 0;
    cfg->rcParams.lookaheadDepth = 0;
    cfg->rcParams.disableIadapt = 1;
    NV_ENC_CONFIG_H264 *h = &cfg->encodeCodecConfig.h264Config;
    h->level = c->level;
    h->idrPeriod = c->gop;
    h->maxNumRefFrames = 1;
    h->repeatSPSPPS = 1;
    h->outputAUD = 1;
    h->chromaFormatIDC = 1;
    h->entropyCodingMode = c->main_profile ? NV_ENC_H264_ENTROPY_CODING_MODE_CABAC
                                           : NV_ENC_H264_ENTROPY_CODING_MODE_CAVLC;
    h->h264VUIParameters = (NV_ENC_CONFIG_H264_VUI_PARAMETERS){
        .videoSignalTypePresentFlag = 1, .videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED,
        .colourDescriptionPresentFlag = 1, .colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709,
        .transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709,
        .colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709
    };
    NV_ENC_INITIALIZE_PARAMS params = {
        .version = NV_ENC_INITIALIZE_PARAMS_VER, .encodeGUID = NV_ENC_CODEC_H264_GUID,
        .presetGUID = NV_ENC_PRESET_P4_GUID, .tuningInfo = NV_ENC_TUNING_INFO_LOW_LATENCY,
        .encodeWidth = c->width, .encodeHeight = c->height, .darWidth = c->width, .darHeight = c->height,
        .frameRateNum = c->fps_num, .frameRateDen = c->fps_den, .enablePTD = 1, .encodeConfig = cfg
    };
    if (n->api.nvEncInitializeEncoder(n->session, &params)) return 0;
    n->initialized = 1;
    for (unsigned i = 0; i < NV_BUFFERS; ++i) {
        NV_ENC_CREATE_INPUT_BUFFER input = {
            .version = NV_ENC_CREATE_INPUT_BUFFER_VER, .width = c->width, .height = c->height,
            .bufferFmt = NV_ENC_BUFFER_FORMAT_NV12
        };
        if (n->api.nvEncCreateInputBuffer(n->session, &input)) return 0;
        n->input[i] = input.inputBuffer;
        NV_ENC_CREATE_BITSTREAM_BUFFER output = { .version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER };
        if (n->api.nvEncCreateBitstreamBuffer(n->session, &output)) return 0;
        n->output[i] = output.bitstreamBuffer;
    }
    return 1;
}

VideoDevice *nv_open(const VideoConfig *c, int ordinal) {
    Nv *n = calloc(1, sizeof(*n));
    if (!n) return NULL;
    n->base = (VideoDevice){ .config = *c, .submit = nv_submit, .receive = nv_receive, .close = nv_close };
    n->cuda = dlopen("libcuda.so.1", RTLD_NOW | RTLD_LOCAL);
    n->lib = dlopen("libnvidia-encode.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!n->cuda || !n->lib) goto fail;
    int (*init)(unsigned) = dlsym(n->cuda, "cuInit");
    int (*get_device)(int *, int) = dlsym(n->cuda, "cuDeviceGet");
    int (*create_context)(void **, unsigned, int) = dlsym(n->cuda, "cuCtxCreate_v2");
    n->destroy_context = dlsym(n->cuda, "cuCtxDestroy_v2");
    __typeof__(NvEncodeAPICreateInstance) *create = dlsym(n->lib, "NvEncodeAPICreateInstance");
    int device;
    n->api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
    if (!init || !get_device || !create_context || !n->destroy_context || !create ||
        init(0) || get_device(&device, ordinal) || create_context(&n->context, 0, device) ||
        create(&n->api)) goto fail;
    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS open = {
        .version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER, .apiVersion = NVENCAPI_VERSION,
        .deviceType = NV_ENC_DEVICE_TYPE_CUDA, .device = n->context
    };
    if (n->api.nvEncOpenEncodeSessionEx(&open, &n->session) || !nv_configure(n)) goto fail;
    return &n->base;
fail:
    nv_close(&n->base);
    return NULL;
}
