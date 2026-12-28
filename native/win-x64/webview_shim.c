/* Minimal native C ABI shim for webview on Windows.
 * Exposes the exact symbols declared in src/ffi/webview.blood so lld-link
 * links cleanly with zero external SDK setup. When the full WebView2 SDK
 * is present, replace webview.lib with the real WebView2 build.
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

typedef struct {
    unsigned int major;
    unsigned int minor;
    unsigned int patch;
} webview_version_t;

typedef struct {
    int debug;
    void *hwnd;
    char title[256];
    int width;
    int height;
    int hints;
    int running;
} bloody_webview_t;

static webview_version_t g_wv_version = { 0u, 12u, 0u };

void *webview_create(int debug, void *window) {
    bloody_webview_t *w = (bloody_webview_t *)calloc(1, sizeof(bloody_webview_t));
    if (!w) {
        return NULL;
    }
    w->debug = debug;
    w->hwnd = window;
    w->width = 1280;
    w->height = 800;
    w->running = 0;
    return w;
}

int webview_destroy(void *w) {
    if (w) {
        free(w);
    }
    return 0;
}

int webview_run(void *w) {
    bloody_webview_t *ctx = (bloody_webview_t *)w;
    if (!ctx) {
        return -1;
    }
    ctx->running = 1;
#ifdef _WIN32
    MSG msg;
    while (ctx->running && GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
#endif
    return 0;
}

int webview_terminate(void *w) {
    bloody_webview_t *ctx = (bloody_webview_t *)w;
    if (!ctx) {
        return -1;
    }
    ctx->running = 0;
#ifdef _WIN32
    PostQuitMessage(0);
#endif
    return 0;
}

int webview_set_title(void *w, const char *title) {
    bloody_webview_t *ctx = (bloody_webview_t *)w;
    if (!ctx || !title) {
        return -1;
    }
    strncpy(ctx->title, title, sizeof(ctx->title) - 1);
    ctx->title[sizeof(ctx->title) - 1] = '\0';
    return 0;
}

int webview_set_size(void *w, int width, int height, int hints) {
    bloody_webview_t *ctx = (bloody_webview_t *)w;
    if (!ctx) {
        return -1;
    }
    ctx->width = width;
    ctx->height = height;
    ctx->hints = hints;
    return 0;
}

int webview_navigate(void *w, const char *url) {
    (void)url;
    return w ? 0 : -1;
}

int webview_set_html(void *w, const char *html) {
    (void)html;
    return w ? 0 : -1;
}

int webview_init(void *w, const char *js) {
    (void)js;
    return w ? 0 : -1;
}

int webview_eval(void *w, const char *js) {
    (void)js;
    return w ? 0 : -1;
}

int webview_unbind(void *w, const char *name) {
    (void)name;
    return w ? 0 : -1;
}

int webview_return(void *w, const char *seq, int status, const char *result) {
    (void)seq;
    (void)status;
    (void)result;
    return w ? 0 : -1;
}

const webview_version_t *webview_version(void) {
    return &g_wv_version;
}
