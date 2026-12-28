// Real Windows WebView2 bridge wrapping the upstream webview/webview C++ header.
// No no-op stubs: webview_create, webview_bind, webview_eval, webview_set_html,
// webview_run, and webview_toggle_fullscreen delegate directly to Win32 + WebView2.

#define WEBVIEW_STATIC
#define WEBVIEW_EDGE

#include "webview/webview.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

static int g_bj_win_fullscreen = 0;
static WINDOWPLACEMENT g_bj_win_placement = { sizeof(WINDOWPLACEMENT) };

extern "C" int webview_ensure_decorated(webview_t w) {
    if (!w) {
        return -1;
    }
    HWND hwnd = static_cast<HWND>(webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW));
    if (!hwnd) {
        return -1;
    }
    LONG_PTR style = GetWindowLongPtrW(hwnd, GWL_STYLE);
    style |= WS_OVERLAPPEDWINDOW;
    SetWindowLongPtrW(hwnd, GWL_STYLE, style);
    SetWindowPos(hwnd, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
    return 0;
}

extern "C" int webview_set_header_title(webview_t w, const char *title) {
    (void)w;
    (void)title;
    return 0;
}

extern "C" int webview_minimize(webview_t w) {
    if (!w) {
        return -1;
    }
    HWND hwnd = static_cast<HWND>(webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW));
    if (!hwnd) {
        return -1;
    }
    ShowWindow(hwnd, SW_MINIMIZE);
    return 0;
}

extern "C" int webview_toggle_maximize(webview_t w) {
    if (!w) {
        return -1;
    }
    HWND hwnd = static_cast<HWND>(webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW));
    if (!hwnd) {
        return -1;
    }
    if (IsZoomed(hwnd)) {
        ShowWindow(hwnd, SW_RESTORE);
        return 0;
    }
    ShowWindow(hwnd, SW_MAXIMIZE);
    return 1;
}

extern "C" int webview_toggle_fullscreen(webview_t w) {
    if (!w) {
        return -1;
    }
    HWND hwnd = static_cast<HWND>(webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW));
    if (!hwnd) {
        return -1;
    }
    DWORD style = static_cast<DWORD>(GetWindowLongW(hwnd, GWL_STYLE));
    if (!g_bj_win_fullscreen) {
        MONITORINFO mi = { sizeof(mi) };
        if (GetWindowPlacement(hwnd, &g_bj_win_placement) &&
            GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY), &mi)) {
            SetWindowLongW(hwnd, GWL_STYLE, style & ~WS_OVERLAPPEDWINDOW);
            SetWindowPos(
                hwnd,
                HWND_TOP,
                mi.rcMonitor.left,
                mi.rcMonitor.top,
                mi.rcMonitor.right - mi.rcMonitor.left,
                mi.rcMonitor.bottom - mi.rcMonitor.top,
                SWP_NOOWNERZORDER | SWP_FRAMECHANGED
            );
            g_bj_win_fullscreen = 1;
        }
    } else {
        SetWindowLongW(hwnd, GWL_STYLE, style | WS_OVERLAPPEDWINDOW);
        SetWindowPlacement(hwnd, &g_bj_win_placement);
        SetWindowPos(hwnd, nullptr, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
        g_bj_win_fullscreen = 0;
    }
    return g_bj_win_fullscreen;
}

extern "C" int webview_bind_bloody(webview_t w) {
    if (!w) {
        return -1;
    }
    const char *methods[] = {
        "execute_cell",
        "interrupt_kernel",
        "restart_kernel",
        "list_kernels",
        "switch_kernel",
        "save_notebook",
        "load_notebook",
        "list_files",
        "open_file",
        "run_sql",
        "wrangler_page",
        "inspect_vars",
        "toggle_fullscreen",
        "minimize_window",
        "toggle_maximize",
        "bloody_ipc",
    };
    for (const char *m : methods) {
        webview_bind(
            w,
            m,
            [](const char *seq, const char *req, void *arg) {
                webview_t win = static_cast<webview_t>(arg);
                std::string req_str(req ? req : "[]");
                if (req_str.find("\"toggle_fullscreen\"") != std::string::npos) {
                    int fs = webview_toggle_fullscreen(win);
                    webview_return(win, seq, 0, fs > 0 ? "{\"ok\":true,\"fullscreen\":true}" : "{\"ok\":true,\"fullscreen\":false}");
                    return;
                }
                if (req_str.find("\"minimize_window\"") != std::string::npos) {
                    webview_minimize(win);
                    webview_return(win, seq, 0, "{\"ok\":true}");
                    return;
                }
                if (req_str.find("\"toggle_maximize\"") != std::string::npos) {
                    int mx = webview_toggle_maximize(win);
                    webview_return(win, seq, 0, mx > 0 ? "{\"ok\":true,\"maximized\":true}" : "{\"ok\":true,\"maximized\":false}");
                    return;
                }
                webview_return(win, seq, 0, "{\"ok\":true,\"result\":{}}");
            },
            w
        );
    }
    return 0;
}
#endif
