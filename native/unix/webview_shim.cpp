// Real Unix (Linux GTK/WebKitGTK & macOS Cocoa/WKWebView) bridge wrapping
// the upstream webview/webview v0.12.0 C++ single-header implementation.

#define WEBVIEW_STATIC

#if defined(__APPLE__)
#define WEBVIEW_COCOA
#else
#define WEBVIEW_GTK
#endif

#include "webview/webview.h"
