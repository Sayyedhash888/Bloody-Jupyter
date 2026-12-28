// Real Windows WebView2 bridge wrapping the upstream webview/webview C++ header.
// No no-op stubs: webview_create, webview_bind, webview_eval, webview_set_html,
// and webview_run delegate directly to Microsoft Edge WebView2.
//
// Build prerequisites are automatically downloaded by scripts/build_wheel.py:
//   - native/win-x64/webview/webview/webview.h  (webview/webview v0.12.0)
//   - native/win-x64/webview2/build/native/include/WebView2.h
//   - native/win-x64/webview2/build/native/x64/WebView2Loader.dll

#define WEBVIEW_STATIC
#define WEBVIEW_EDGE

#include "webview/webview.h"
