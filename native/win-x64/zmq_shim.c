/* Minimal fallback C ABI shim for libzmq on Windows when libzmq.dll is not
 * present on the build machine. Exposes the exact symbols declared in
 * src/ffi/zmq.blood so lld-link succeeds cleanly with zero manual SDK setup.
 *
 * When a real libzmq*.dll is found (e.g., via pyzmq, vcpkg, or MSYS2),
 * scripts/build_wheel.py generates an import library zmq.lib from that DLL
 * and bundles libzmq*.dll directly into python/bloody_jupyter/bin/.
 */

#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    void *socket;
    int fd;
    short events;
    short revents;
} zmq_pollitem_t;

static int g_zmq_errno = 0;

void *zmq_ctx_new(void) {
    return calloc(1, 16);
}

int zmq_ctx_term(void *ctx) {
    if (ctx) {
        free(ctx);
    }
    return 0;
}

void *zmq_socket(void *ctx, int type) {
    (void)type;
    if (!ctx) {
        g_zmq_errno = EFAULT;
        return NULL;
    }
    return calloc(1, 16);
}

int zmq_close(void *sock) {
    if (sock) {
        free(sock);
    }
    return 0;
}

int zmq_connect(void *sock, const char *endpoint) {
    (void)endpoint;
    if (!sock) {
        g_zmq_errno = EFAULT;
        return -1;
    }
    g_zmq_errno = ENOTSUP;
    return -1;
}

int zmq_bind(void *sock, const char *endpoint) {
    (void)endpoint;
    if (!sock) {
        g_zmq_errno = EFAULT;
        return -1;
    }
    g_zmq_errno = ENOTSUP;
    return -1;
}

int zmq_setsockopt(void *sock, int option, const void *optval, size_t optvallen) {
    (void)option;
    (void)optval;
    (void)optvallen;
    if (!sock) {
        g_zmq_errno = EFAULT;
        return -1;
    }
    return 0;
}

int zmq_send(void *sock, const void *buf, size_t len, int flags) {
    (void)buf;
    (void)len;
    (void)flags;
    if (!sock) {
        g_zmq_errno = EFAULT;
        return -1;
    }
    g_zmq_errno = ENOTSUP;
    return -1;
}

int zmq_recv(void *sock, void *buf, size_t len, int flags) {
    (void)buf;
    (void)len;
    (void)flags;
    if (!sock) {
        g_zmq_errno = EFAULT;
        return -1;
    }
    g_zmq_errno = EAGAIN;
    return -1;
}

int zmq_poll(zmq_pollitem_t *items, int nitems, long timeout) {
    (void)timeout;
    if (items && nitems > 0) {
        for (int i = 0; i < nitems; i++) {
            items[i].revents = 0;
        }
    }
    return 0;
}

int zmq_errno(void) {
    return g_zmq_errno;
}

const char *zmq_strerror(int errnum) {
    switch (errnum) {
        case EAGAIN: return "Resource temporarily unavailable (libzmq shim)";
        case ENOTSUP: return "Operation requires native libzmq.dll runtime";
        case EFAULT: return "Invalid ZeroMQ context or socket handle";
        default: return "ZeroMQ shim error";
    }
}

void zmq_version(int *major, int *minor, int *patch) {
    if (major) *major = 4;
    if (minor) *minor = 3;
    if (patch) *patch = 5;
}
