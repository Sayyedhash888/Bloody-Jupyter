// Real Unix (Linux GTK/WebKitGTK & macOS Cocoa/WKWebView) bridge wrapping
// the upstream webview/webview v0.12.0 C++ single-header implementation.
// Enables decorated window controls (minimize, maximize, close) on GTK/WSLg,
// exposes `webview_toggle_fullscreen`, and wires `webview_bind_bloody` to a
// persistent `python3 -m bloody_jupyter.bridge` subprocess (real ipykernel/ZMQ).

#define WEBVIEW_STATIC

#if defined(__APPLE__)
#define WEBVIEW_COCOA
#else
#define WEBVIEW_GTK
#endif

#include "webview/webview.h"

#if defined(__APPLE__)
#import <Cocoa/Cocoa.h>
#else
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#endif

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <unistd.h>
#include <sys/types.h>
#include <sys/wait.h>

static int g_bj_is_fullscreen = 0;
static std::mutex g_bj_rpc_mutex;
static FILE *g_bj_to_py = nullptr;
static FILE *g_bj_from_py = nullptr;
static pid_t g_bj_py_pid = -1;
static unsigned long g_bj_next_id = 1;
#if !defined(__APPLE__)
static GtkWidget *g_bj_header_bar = nullptr;
#endif

static bool bj_ensure_python_bridge() {
    if (g_bj_to_py && g_bj_from_py) {
        return true;
    }
    int in_pipe[2];
    int out_pipe[2];
    if (pipe(in_pipe) != 0 || pipe(out_pipe) != 0) {
        return false;
    }
    pid_t pid = fork();
    if (pid < 0) {
        close(in_pipe[0]); close(in_pipe[1]);
        close(out_pipe[0]); close(out_pipe[1]);
        return false;
    }
    if (pid == 0) {
        dup2(in_pipe[0], STDIN_FILENO);
        dup2(out_pipe[1], STDOUT_FILENO);
        close(in_pipe[0]); close(in_pipe[1]);
        close(out_pipe[0]); close(out_pipe[1]);
        execlp("python3", "python3", "-m", "bloody_jupyter.bridge", nullptr);
        execlp("python", "python", "-m", "bloody_jupyter.bridge", nullptr);
        _exit(127);
    }
    close(in_pipe[0]);
    close(out_pipe[1]);
    g_bj_to_py = fdopen(in_pipe[1], "w");
    g_bj_from_py = fdopen(out_pipe[0], "r");
    g_bj_py_pid = pid;
    return (g_bj_to_py != nullptr && g_bj_from_py != nullptr);
}

static std::string bj_call_python_bridge(const std::string &payload_json) {
    std::lock_guard<std::mutex> lock(g_bj_rpc_mutex);
    if (!bj_ensure_python_bridge()) {
        return "{\"ok\":false,\"error\":\"failed to start python3 -m bloody_jupyter.bridge\"}";
    }
    unsigned long req_id = g_bj_next_id++;
    std::string line = payload_json;
    // Strip wrapping newlines so JSON-lines framing stays intact.
    for (char &c : line) {
        if (c == '\n' || c == '\r') c = ' ';
    }
    if (!line.empty() && line.front() == '{') {
        line = "{\"id\":" + std::to_string(req_id) + "," + line.substr(1);
    }
    line.push_back('\n');
    if (fputs(line.c_str(), g_bj_to_py) == EOF || fflush(g_bj_to_py) == EOF) {
        fclose(g_bj_to_py);
        fclose(g_bj_from_py);
        g_bj_to_py = nullptr;
        g_bj_from_py = nullptr;
        return "{\"ok\":false,\"error\":\"bridge pipe closed\"}";
    }
    std::string resp;
    char buf[8192];
    while (fgets(buf, sizeof(buf), g_bj_from_py)) {
        resp += buf;
        if (!resp.empty() && resp.back() == '\n') {
            break;
        }
    }
    if (resp.empty()) {
        return "{\"ok\":false,\"error\":\"empty response from python bridge\"}";
    }
    return resp;
}

#if !defined(__APPLE__)
static void bj_tune_webkit_settings(webview_t w) {
    if (!w) {
        return;
    }
    void *controller = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_BROWSER_CONTROLLER);
    if (!controller) {
        return;
    }
    WebKitWebView *wk = WEBKIT_WEB_VIEW(controller);
    WebKitSettings *settings = webkit_web_view_get_settings(wk);
    if (settings) {
        const char *hw_env = std::getenv("BLOODY_JUPYTER_WEBKIT_HW_ACCEL");
        bool want_hw = (hw_env && (hw_env[0] == '1' || hw_env[0] == 't' || hw_env[0] == 'T'));
        webkit_settings_set_hardware_acceleration_policy(
            settings,
            want_hw ? WEBKIT_HARDWARE_ACCELERATION_POLICY_ON_DEMAND
                    : WEBKIT_HARDWARE_ACCELERATION_POLICY_NEVER
        );
        webkit_settings_set_enable_media_stream(settings, FALSE);
        webkit_settings_set_enable_plugins(settings, FALSE);
        webkit_settings_set_enable_developer_extras(settings, FALSE);
        webkit_settings_set_javascript_can_open_windows_automatically(settings, FALSE);
        webkit_settings_set_enable_hyperlink_auditing(settings, FALSE);
        webkit_settings_set_enable_page_cache(settings, FALSE);
    }
    WebKitWebContext *ctx = webkit_web_view_get_context(wk);
    if (ctx) {
        webkit_web_context_set_cache_model(ctx, WEBKIT_CACHE_MODEL_DOCUMENT_VIEWER);
        webkit_web_context_set_spell_checking_enabled(ctx, FALSE);
    }
}
#endif

extern "C" int webview_ensure_decorated(webview_t w) {
    if (!w) {
        return -1;
    }
    void *native = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW);
    if (!native) {
        return -1;
    }
#if !defined(__APPLE__)
    GtkWindow *win = GTK_WINDOW(native);
    gtk_window_set_decorated(win, TRUE);
    gtk_window_set_resizable(win, TRUE);
    gtk_window_set_type_hint(win, GDK_WINDOW_TYPE_HINT_NORMAL);
    if (!g_bj_header_bar) {
        GtkWidget *header = gtk_header_bar_new();
        gtk_header_bar_set_show_close_button(GTK_HEADER_BAR(header), TRUE);
        gtk_header_bar_set_decoration_layout(GTK_HEADER_BAR(header), "menu:minimize,maximize,close");
        const char *current_title = gtk_window_get_title(win);
        if (current_title) {
            gtk_header_bar_set_title(GTK_HEADER_BAR(header), current_title);
        }
        gtk_widget_show_all(header);
        gtk_window_set_titlebar(win, header);
        g_bj_header_bar = header;
    }
    GdkWindow *gdk_win = gtk_widget_get_window(GTK_WIDGET(win));
    if (gdk_win) {
        gdk_window_set_decorations(
            gdk_win,
            static_cast<GdkWMDecoration>(
                GDK_DECOR_BORDER | GDK_DECOR_TITLE | GDK_DECOR_MINIMIZE |
                GDK_DECOR_MAXIMIZE | GDK_DECOR_MENU | GDK_DECOR_RESIZEH
            )
        );
    }
    bj_tune_webkit_settings(w);
#endif
    return 0;
}

extern "C" int webview_set_header_title(webview_t w, const char *title) {
    if (!w || !title) {
        return -1;
    }
#if !defined(__APPLE__)
    if (g_bj_header_bar) {
        gtk_header_bar_set_title(GTK_HEADER_BAR(g_bj_header_bar), title);
    }
#endif
    return 0;
}

extern "C" int webview_minimize(webview_t w) {
    if (!w) {
        return -1;
    }
    void *native = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW);
    if (!native) {
        return -1;
    }
#if defined(__APPLE__)
    NSWindow *ns_win = (__bridge NSWindow *)native;
    if (ns_win) {
        [ns_win miniaturize:nil];
        return 0;
    }
    return -1;
#else
    gtk_window_iconify(GTK_WINDOW(native));
    return 0;
#endif
}

extern "C" int webview_toggle_maximize(webview_t w) {
    if (!w) {
        return -1;
    }
    void *native = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW);
    if (!native) {
        return -1;
    }
#if defined(__APPLE__)
    NSWindow *ns_win = (__bridge NSWindow *)native;
    if (ns_win) {
        [ns_win zoom:nil];
        return [ns_win isZoomed] ? 1 : 0;
    }
    return -1;
#else
    GtkWindow *win = GTK_WINDOW(native);
    if (gtk_window_is_maximized(win)) {
        gtk_window_unmaximize(win);
        return 0;
    }
    gtk_window_maximize(win);
    return 1;
#endif
}

extern "C" int webview_toggle_fullscreen(webview_t w) {
    if (!w) {
        return -1;
    }
    void *native = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_UI_WINDOW);
    if (!native) {
        return -1;
    }
#if defined(__APPLE__)
    NSWindow *ns_win = (__bridge NSWindow *)native;
    if (ns_win) {
        [ns_win toggleFullScreen:nil];
        g_bj_is_fullscreen = !g_bj_is_fullscreen;
        return g_bj_is_fullscreen;
    }
    return -1;
#else
    GtkWindow *win = GTK_WINDOW(native);
    if (g_bj_is_fullscreen) {
        gtk_window_unfullscreen(win);
        g_bj_is_fullscreen = 0;
    } else {
        gtk_window_fullscreen(win);
        g_bj_is_fullscreen = 1;
    }
    return g_bj_is_fullscreen;
#endif
}

static void bj_bind_method(webview_t w, const char *name) {
    std::string method_name(name);
    webview_bind(
        w,
        name,
        [](const char *seq, const char *req, void *arg) {
            webview_t win = static_cast<webview_t>(arg);
            std::string seq_str(seq ? seq : "");
            std::string req_str(req ? req : "[]");
            if (req_str.find("\"toggle_fullscreen\"") != std::string::npos) {
                int fs = webview_toggle_fullscreen(win);
                webview_return(win, seq_str.c_str(), 0, fs > 0 ? "{\"ok\":true,\"fullscreen\":true}" : "{\"ok\":true,\"fullscreen\":false}");
                return;
            }
            if (req_str.find("\"minimize_window\"") != std::string::npos || req_str.find("\"webview_minimize\"") != std::string::npos) {
                webview_minimize(win);
                webview_return(win, seq_str.c_str(), 0, "{\"ok\":true}");
                return;
            }
            if (req_str.find("\"toggle_maximize\"") != std::string::npos || req_str.find("\"webview_toggle_maximize\"") != std::string::npos) {
                int mx = webview_toggle_maximize(win);
                webview_return(win, seq_str.c_str(), 0, mx > 0 ? "{\"ok\":true,\"maximized\":true}" : "{\"ok\":true,\"maximized\":false}");
                return;
            }
            // Extract first JSON string argument when webview passes `["{...}"]`
            std::string payload = req_str;
            if (payload.size() >= 4 && payload[0] == '[' && payload[1] == '"') {
                std::string unesc;
                for (size_t i = 2; i + 1 < payload.size(); i++) {
                    if (payload[i] == '\\' && i + 1 < payload.size()) {
                        char nx = payload[++i];
                        if (nx == 'n') unesc.push_back('\n');
                        else if (nx == 'r') unesc.push_back('\r');
                        else if (nx == 't') unesc.push_back('\t');
                        else unesc.push_back(nx);
                    } else if (payload[i] == '"') {
                        break;
                    } else {
                        unesc.push_back(payload[i]);
                    }
                }
                if (!unesc.empty() && unesc[0] == '{') {
                    payload = unesc;
                }
            }
            std::thread([win, seq_str, payload]() {
                std::string result = bj_call_python_bridge(payload);
                webview_return(win, seq_str.c_str(), 0, result.c_str());
            }).detach();
        },
        w
    );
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
        bj_bind_method(w, m);
    }
    return 0;
}
