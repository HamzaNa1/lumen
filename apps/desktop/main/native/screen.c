#include <stdint.h>

#if defined(_WIN32)
#include <windows.h>

uint64_t lumen_screen_acquire(void) {
    REASON_CONTEXT reason = {0};
    reason.Version = POWER_REQUEST_CONTEXT_VERSION;
    reason.Flags = POWER_REQUEST_CONTEXT_SIMPLE_STRING;
    reason.Reason.SimpleReasonString = L"Lumen media playback";
    HANDLE request = PowerCreateRequest(&reason);
    if (request == INVALID_HANDLE_VALUE) return 0;
    if (!PowerSetRequest(request, PowerRequestDisplayRequired)) {
        CloseHandle(request);
        return 0;
    }
    PowerSetRequest(request, PowerRequestSystemRequired);
    return (uintptr_t)request;
}

void lumen_screen_release(uint64_t handle) {
    HANDLE request = (HANDLE)(uintptr_t)handle;
    PowerClearRequest(request, PowerRequestDisplayRequired);
    PowerClearRequest(request, PowerRequestSystemRequired);
    CloseHandle(request);
}

#elif defined(__APPLE__)
#include <IOKit/pwr_mgt/IOPMLib.h>

uint64_t lumen_screen_acquire(void) {
    IOPMAssertionID assertion = kIOPMNullAssertionID;
    IOReturn result = IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleDisplaySleep,
        kIOPMAssertionLevelOn, CFSTR("Lumen media playback"), &assertion);
    return result == kIOReturnSuccess ? assertion : 0;
}

void lumen_screen_release(uint64_t handle) {
    IOPMAssertionRelease((IOPMAssertionID)handle);
}

#else
#include <dlfcn.h>
#include <stdlib.h>

#define SAVER "org.freedesktop.ScreenSaver"
#define PORTAL "org.freedesktop.portal.Desktop"
#define REASON "Playing media"

typedef struct {
    void *lib, *bus, *reply, *xlib, *display;
    int session, x11;
    int (*call)(void *, const char *, const char *, const char *, const char *, void *, void **, const char *, ...);
    void *(*close_bus)(void *);
    void *(*unref)(void *);
    const char *path;
    uint32_t cookie;
    void (*suspend)(void *, int);
    int (*close_display)(void *);
} Inhibitor;

static int inhibit_session(Inhibitor *s) {
    s->lib = dlopen("libsystemd.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!s->lib) s->lib = dlopen("libelogind.so.0", RTLD_NOW | RTLD_LOCAL);
    if (!s->lib) return 0;
    int (*open_bus)(void **) = dlsym(s->lib, "sd_bus_open_user");
    int (*timeout)(void *, uint64_t) = dlsym(s->lib, "sd_bus_set_method_call_timeout");
    int (*read_reply)(void *, const char *, ...) = dlsym(s->lib, "sd_bus_message_read");
    s->call = dlsym(s->lib, "sd_bus_call_method");
    s->close_bus = dlsym(s->lib, "sd_bus_flush_close_unref");
    s->unref = dlsym(s->lib, "sd_bus_message_unref");
    if (!open_bus || !timeout || !read_reply || !s->call || !s->close_bus || !s->unref ||
        open_bus(&s->bus) < 0 || timeout(s->bus, 500000) < 0) return 0;

    if (s->call(s->bus, SAVER, "/org/freedesktop/ScreenSaver", SAVER, "Inhibit",
                NULL, &s->reply, "ss", "Lumen", REASON) >= 0)
        return read_reply(s->reply, "u", &s->cookie) > 0;
    // The portal's idle flag leaves explicit sleep and logout available to the viewer.
    if (s->call(s->bus, PORTAL, "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Inhibit",
                "Inhibit", NULL, &s->reply, "sua{sv}", "", 8u, 1, "reason", "s", REASON) < 0) return 0;
    return read_reply(s->reply, "o", &s->path) > 0;
}

static int inhibit_x11(Inhibitor *s) {
    if (!getenv("DISPLAY")) return 0;
    s->xlib = dlopen("libXss.so.1", RTLD_NOW | RTLD_LOCAL);
    if (!s->xlib) return 0;
    void *(*open_display)(const char *) = dlsym(s->xlib, "XOpenDisplay");
    int (*query)(void *, int *, int *) = dlsym(s->xlib, "XScreenSaverQueryExtension");
    int (*version)(void *, int *, int *) = dlsym(s->xlib, "XScreenSaverQueryVersion");
    int (*flush)(void *) = dlsym(s->xlib, "XFlush");
    s->close_display = dlsym(s->xlib, "XCloseDisplay");
    s->suspend = dlsym(s->xlib, "XScreenSaverSuspend");
    if (!open_display || !query || !version || !flush || !s->close_display || !s->suspend) return 0;
    s->display = open_display(NULL);
    if (!s->display) return 0;
    int major, minor;
    if (!query(s->display, &major, &minor) || !version(s->display, &major, &minor) ||
        major < 1 || (major == 1 && minor < 1)) return 0;
    s->suspend(s->display, 1);
    flush(s->display);
    return 1;
}

static void disconnect(Inhibitor *s) {
    if (s->reply) s->unref(s->reply);
    if (s->bus) s->close_bus(s->bus);
    if (s->display) s->close_display(s->display);
    if (s->lib) dlclose(s->lib);
    if (s->xlib) dlclose(s->xlib);
}

uint64_t lumen_screen_acquire(void) {
    Inhibitor *s = calloc(1, sizeof(*s));
    if (!s) return 0;
    // A portal may return a request path even when its screensaver backend is missing.
    s->x11 = inhibit_x11(s);
    s->session = inhibit_session(s);
    if (s->session || s->x11) return (uintptr_t)s;
    disconnect(s);
    free(s);
    return 0;
}

void lumen_screen_release(uint64_t handle) {
    Inhibitor *s = (Inhibitor *)(uintptr_t)handle;
    if (s->x11) s->suspend(s->display, 0);
    if (s->session) {
        if (s->path) s->call(s->bus, PORTAL, s->path, "org.freedesktop.portal.Request", "Close", NULL, NULL, "");
        else s->call(s->bus, SAVER, "/org/freedesktop/ScreenSaver", SAVER, "UnInhibit", NULL, NULL, "u", s->cookie);
    }
    disconnect(s);
    free(s);
}
#endif
