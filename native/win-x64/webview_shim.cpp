// Real Windows WebView2 bridge wrapping the upstream webview/webview C++ header.
// Exposes window controls (minimize, maximize, fullscreen) and wires
// `webview_bind_bloody` to a persistent `<python> -m bloody_jupyter.bridge`
// child process via Win32 anonymous pipes (`CREATE_NO_WINDOW`).

#define WEBVIEW_STATIC
#define WEBVIEW_EDGE

#include "webview/webview.h"

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

static int g_bj_win_fullscreen = 0;
static WINDOWPLACEMENT g_bj_win_placement = { sizeof(WINDOWPLACEMENT) };

static std::mutex g_bj_rpc_mutex;
static HANDLE g_bj_to_py = NULL;
static HANDLE g_bj_from_py = NULL;
static HANDLE g_bj_py_proc = NULL;
static std::string g_bj_rx_buf;
static unsigned long g_bj_next_id = 1;

static std::wstring bj_get_python_exe() {
    wchar_t buf[MAX_PATH * 2];
    DWORD len = GetEnvironmentVariableW(L"BLOODY_JUPYTER_PYTHON", buf, MAX_PATH * 2);
    if (len > 0 && len < MAX_PATH * 2) {
        return std::wstring(buf, len);
    }
    return L"python";
}

static void bj_close_bridge_handles() {
    if (g_bj_to_py) {
        CloseHandle(g_bj_to_py);
        g_bj_to_py = NULL;
    }
    if (g_bj_from_py) {
        CloseHandle(g_bj_from_py);
        g_bj_from_py = NULL;
    }
    if (g_bj_py_proc) {
        CloseHandle(g_bj_py_proc);
        g_bj_py_proc = NULL;
    }
    g_bj_rx_buf.clear();
}

static bool bj_ensure_python_bridge() {
    if (g_bj_to_py && g_bj_from_py) {
        DWORD exit_code = 0;
        if (g_bj_py_proc && GetExitCodeProcess(g_bj_py_proc, &exit_code) && exit_code == STILL_ACTIVE) {
            return true;
        }
        bj_close_bridge_handles();
    }

    SECURITY_ATTRIBUTES sa = {};
    sa.nLength = sizeof(SECURITY_ATTRIBUTES);
    sa.bInheritHandle = TRUE;
    sa.lpSecurityDescriptor = NULL;

    HANDLE child_stdin_r = NULL, child_stdin_w = NULL;
    HANDLE child_stdout_r = NULL, child_stdout_w = NULL;

    if (!CreatePipe(&child_stdin_r, &child_stdin_w, &sa, 0)) {
        return false;
    }
    if (!CreatePipe(&child_stdout_r, &child_stdout_w, &sa, 0)) {
        CloseHandle(child_stdin_r);
        CloseHandle(child_stdin_w);
        return false;
    }

    // Ensure the parent-side pipe ends are NOT inherited by the child process.
    SetHandleInformation(child_stdin_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(child_stdout_r, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOW si = {};
    si.cb = sizeof(STARTUPINFOW);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = child_stdin_r;
    si.hStdOutput = child_stdout_w;
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);

    PROCESS_INFORMATION pi = {};
    std::wstring py_exe = bj_get_python_exe();
    std::wstring cmd_w = L"\"" + py_exe + L"\" -u -m bloody_jupyter.bridge";
    std::vector<wchar_t> cmd_buf(cmd_w.begin(), cmd_w.end());
    cmd_buf.push_back(L'\0');

    BOOL ok = CreateProcessW(
        NULL,
        cmd_buf.data(),
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW,
        NULL,
        NULL,
        &si,
        &pi
    );

    CloseHandle(child_stdin_r);
    CloseHandle(child_stdout_w);

    if (!ok) {
        CloseHandle(child_stdin_w);
        CloseHandle(child_stdout_r);
        return false;
    }

    CloseHandle(pi.hThread);
    g_bj_to_py = child_stdin_w;
    g_bj_from_py = child_stdout_r;
    g_bj_py_proc = pi.hProcess;
    g_bj_rx_buf.clear();
    return true;
}

static std::string bj_call_python_bridge(const std::string &payload_json) {
    std::lock_guard<std::mutex> lock(g_bj_rpc_mutex);
    if (!bj_ensure_python_bridge()) {
        return "{\"ok\":false,\"error\":\"failed to start python -m bloody_jupyter.bridge\"}";
    }

    unsigned long req_id = g_bj_next_id++;
    std::string line = payload_json;
    for (char &c : line) {
        if (c == '\n' || c == '\r') c = ' ';
    }
    if (!line.empty() && line.front() == '{') {
        line = "{\"id\":" + std::to_string(req_id) + "," + line.substr(1);
    }
    line.push_back('\n');

    DWORD written = 0;
    if (!WriteFile(g_bj_to_py, line.data(), static_cast<DWORD>(line.size()), &written, NULL)) {
        bj_close_bridge_handles();
        return "{\"ok\":false,\"error\":\"bridge write failed\"}";
    }

    for (;;) {
        size_t nl = g_bj_rx_buf.find('\n');
        if (nl != std::string::npos) {
            std::string resp = g_bj_rx_buf.substr(0, nl);
            g_bj_rx_buf.erase(0, nl + 1);
            if (!resp.empty() && resp.back() == '\r') {
                resp.pop_back();
            }
            return resp.empty() ? "{\"ok\":false,\"error\":\"empty bridge response\"}" : resp;
        }
        char buf[8192];
        DWORD read_bytes = 0;
        if (!ReadFile(g_bj_from_py, buf, sizeof(buf), &read_bytes, NULL) || read_bytes == 0) {
            bj_close_bridge_handles();
            return "{\"ok\":false,\"error\":\"bridge pipe closed\"}";
        }
        g_bj_rx_buf.append(buf, read_bytes);
    }
}

static std::string bj_extract_payload(const char *req) {
    std::string req_str(req ? req : "[]");
    if (req_str.size() >= 4 && req_str[0] == '[' && req_str[1] == '"') {
        std::string unesc;
        for (size_t i = 2; i + 1 < req_str.size(); i++) {
            if (req_str[i] == '\\' && i + 1 < req_str.size()) {
                char nx = req_str[++i];
                if (nx == 'n') unesc.push_back('\n');
                else if (nx == 'r') unesc.push_back('\r');
                else if (nx == 't') unesc.push_back('\t');
                else unesc.push_back(nx);
            } else if (req_str[i] == '"') {
                break;
            } else {
                unesc.push_back(req_str[i]);
            }
        }
        if (!unesc.empty() && unesc[0] == '{') {
            return unesc;
        }
    }
    return req_str;
}

static void bj_set_webview_low_memory(webview_t w) {
    if (!w) {
        return;
    }
    void *ctrl_raw = webview_get_native_handle(w, WEBVIEW_NATIVE_HANDLE_KIND_WEBVIEW_CONTROLLER);
    if (!ctrl_raw) {
        return;
    }
#ifdef __ICoreWebView2_19_INTERFACE_DEFINED__
    ICoreWebView2Controller *controller = static_cast<ICoreWebView2Controller *>(ctrl_raw);
    ICoreWebView2 *core = nullptr;
    if (SUCCEEDED(controller->get_CoreWebView2(&core)) && core) {
        ICoreWebView2_19 *core19 = nullptr;
        if (SUCCEEDED(core->QueryInterface(IID_PPV_ARGS(&core19))) && core19) {
            core19->put_MemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            core19->Release();
        }
        core->Release();
    }
#else
    (void)ctrl_raw;
#endif
}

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

    // Apply embedded icon (group 1 from package.blood windows.icon) or fallback .ico path
    HICON h_small = static_cast<HICON>(LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1), IMAGE_ICON, 16, 16, LR_DEFAULTCOLOR));
    HICON h_big = static_cast<HICON>(LoadImageW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1), IMAGE_ICON, 48, 48, LR_DEFAULTCOLOR));
    if (!h_small || !h_big) {
        wchar_t icon_path[MAX_PATH * 2];
        DWORD len = GetEnvironmentVariableW(L"BLOODY_JUPYTER_ICON_PATH", icon_path, MAX_PATH * 2);
        if (len > 0 && len < MAX_PATH * 2) {
            if (!h_small) h_small = static_cast<HICON>(LoadImageW(nullptr, icon_path, IMAGE_ICON, 16, 16, LR_LOADFROMFILE));
            if (!h_big) h_big = static_cast<HICON>(LoadImageW(nullptr, icon_path, IMAGE_ICON, 48, 48, LR_LOADFROMFILE));
        }
    }
    if (h_small) {
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(h_small));
        SetClassLongPtrW(hwnd, GCLP_HICONSM, reinterpret_cast<LONG_PTR>(h_small));
    }
    if (h_big) {
        SendMessageW(hwnd, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(h_big));
        SetClassLongPtrW(hwnd, GCLP_HICON, reinterpret_cast<LONG_PTR>(h_big));
    }
    bj_set_webview_low_memory(w);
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
                std::string seq_str(seq ? seq : "");
                std::string req_str(req ? req : "[]");
                if (req_str.find("\"toggle_fullscreen\"") != std::string::npos) {
                    int fs = webview_toggle_fullscreen(win);
                    webview_return(win, seq_str.c_str(), 0, fs > 0 ? "{\"ok\":true,\"fullscreen\":true}" : "{\"ok\":true,\"fullscreen\":false}");
                    return;
                }
                if (req_str.find("\"minimize_window\"") != std::string::npos) {
                    webview_minimize(win);
                    webview_return(win, seq_str.c_str(), 0, "{\"ok\":true}");
                    return;
                }
                if (req_str.find("\"toggle_maximize\"") != std::string::npos) {
                    int mx = webview_toggle_maximize(win);
                    webview_return(win, seq_str.c_str(), 0, mx > 0 ? "{\"ok\":true,\"maximized\":true}" : "{\"ok\":true,\"maximized\":false}");
                    return;
                }
                if (req_str.find("\"set_title\"") != std::string::npos) {
                    std::string p = bj_extract_payload(req);
                    size_t pos = p.find("\"title\"");
                    if (pos != std::string::npos) {
                        size_t q1 = p.find('"', p.find(':', pos) + 1);
                        size_t q2 = (q1 != std::string::npos) ? p.find('"', q1 + 1) : std::string::npos;
                        if (q1 != std::string::npos && q2 != std::string::npos) {
                            std::string t = p.substr(q1 + 1, q2 - q1 - 1);
                            webview_set_title(win, t.c_str());
                        }
                    }
                    webview_return(win, seq_str.c_str(), 0, "{\"ok\":true}");
                    return;
                }
                std::string payload = bj_extract_payload(req);
                std::thread([win, seq_str, payload]() {
                    std::string result = bj_call_python_bridge(payload);
                    webview_return(win, seq_str.c_str(), 0, result.c_str());
                }).detach();
            },
            w
        );
    }
    return 0;
}
#endif
