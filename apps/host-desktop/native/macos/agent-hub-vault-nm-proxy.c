#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_FRAME_BYTES (1024U * 1024U)

static int read_exact(int fd, uint8_t *buf, size_t count) {
  size_t total = 0;
  while (total < count) {
    ssize_t n = read(fd, buf + total, count - total);
    if (n <= 0) return 0;
    total += (size_t)n;
  }
  return 1;
}

static int write_exact(int fd, const uint8_t *buf, size_t count) {
  size_t total = 0;
  while (total < count) {
    ssize_t n = write(fd, buf + total, count - total);
    if (n <= 0) return 0;
    total += (size_t)n;
  }
  return 1;
}

static uint8_t *read_frame(int fd, uint32_t *out_len) {
  uint32_t len = 0;
  if (!read_exact(fd, (uint8_t *)&len, 4)) return NULL;
  if (len == 0 || len > MAX_FRAME_BYTES) return NULL;
  uint8_t *payload = (uint8_t *)malloc(len);
  if (!payload) return NULL;
  if (!read_exact(fd, payload, len)) {
    free(payload);
    return NULL;
  }
  *out_len = len;
  return payload;
}

static int write_frame(int fd, const uint8_t *payload, uint32_t len) {
  if (!write_exact(fd, (const uint8_t *)&len, 4)) return 0;
  return write_exact(fd, payload, len);
}

static void emit_error_frame(const char *code, const char *msg) {
  char buf[512];
  int n = snprintf(buf, sizeof(buf), "{\"ok\":false,\"errorCode\":\"%s\",\"message\":\"%s\"}", code, msg);
  if (n > 0 && (size_t)n < sizeof(buf)) {
    write_frame(STDOUT_FILENO, (const uint8_t *)buf, (uint32_t)n);
  }
}

static int connect_unix_socket(const char *socket_path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (strlen(socket_path) >= sizeof(addr.sun_path)) {
    close(fd);
    return -1;
  }
  strncpy(addr.sun_path, socket_path, sizeof(addr.sun_path) - 1);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return -1;
  }
  return fd;
}

int main(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--version") == 0) {
      printf("1.0.0\n");
      return 0;
    }
  }

  char socket_path[512];
  const char *env_sock = getenv("AGENT_HUB_VAULT_NM_SOCKET");
  if (env_sock && env_sock[0] != '\0') {
    snprintf(socket_path, sizeof(socket_path), "%s", env_sock);
  } else {
    const char *home = getenv("HOME");
    if (!home) home = "";
    snprintf(socket_path, sizeof(socket_path), "%s/.config/agent-hub/vault-nm.sock", home);
  }

  for (;;) {
    uint32_t req_len = 0;
    uint8_t *req = read_frame(STDIN_FILENO, &req_len);
    if (!req) break;

    int sock = connect_unix_socket(socket_path);
    if (sock < 0) {
      free(req);
      emit_error_frame("DESKTOP_NOT_RUNNING", "Agent Hub Host Manager desktop is not running");
      continue;
    }

    int sent = write_frame(sock, req, req_len);
    free(req);
    if (!sent) {
      close(sock);
      emit_error_frame("BRIDGE_WRITE_FAILED", "Failed to send request to desktop vault");
      continue;
    }

    uint32_t resp_len = 0;
    uint8_t *resp = read_frame(sock, &resp_len);
    close(sock);
    if (!resp) {
      emit_error_frame("BRIDGE_READ_FAILED", "Desktop vault closed connection without response");
      continue;
    }

    int wrote = write_frame(STDOUT_FILENO, resp, resp_len);
    free(resp);
    if (!wrote) break;
  }
  return 0;
}
