#include "civetweb.c"

// CivetWeb keeps its nonblocking socket private. Never consume a pipelined request.
int lumen_peer_closed(const struct mg_connection *conn) {
    struct mg_pollfd p = {0};
    p.fd = conn->client.sock;
    p.events = POLLIN;
    if (poll(&p, 1, 0) <= 0) return 0;
    if (p.revents & POLLERR) return 1;
    char byte;
    int n = (int)recv(p.fd, &byte, 1, MSG_PEEK);
    if (n >= 0) return n == 0;
#ifdef _WIN32
    int error = WSAGetLastError();
#else
    int error = errno;
#endif
    return !ERROR_TRY_AGAIN(error);
}
