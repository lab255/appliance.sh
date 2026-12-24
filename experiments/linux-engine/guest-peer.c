// Runs inside the guest as the other end of the vsock tests. The first version
// of the lab used socat for this; its own buffering deadlocks on large echoes,
// which looked like an engine fault on every engine.
#include <arpa/inet.h>
#include <fcntl.h>
#include <linux/vm_sockets.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

enum { ECHO = 5001, WHOLE = 5002, GUEST_CLOSES = 5003, SINK = 5004, TCP_ECHO = 7000 };

static int put(int fd, const char *p, size_t n) {
  while (n) {
    ssize_t w = write(fd, p, n);
    if (w <= 0) return -1;
    p += w, n -= w;
  }
  return 0;
}

static void *serve(void *arg) {
  int fd = (int)((intptr_t)arg >> 16), port = (intptr_t)arg & 0xffff;
  size_t cap = 65536, len = 0;
  char *buf = malloc(cap);
  ssize_t n;
  if (port == ECHO || port == TCP_ECHO) {
    while ((n = read(fd, buf, cap)) > 0 && !put(fd, buf, n));
  } else if (port == WHOLE) {  // answer only after the host's end of stream
    while ((n = read(fd, buf + len, cap - len)) > 0)
      if ((len += n) == cap) buf = realloc(buf, cap *= 2);
    put(fd, buf, len);
    sleep(1);
    put(fd, "tail\n", 5);
  } else if (port == GUEST_CLOSES) {  // end our stream first, keep reading
    int out = open("/tmp/late.part", O_WRONLY | O_CREAT | O_TRUNC, 0600);
    put(fd, "hi\n", 3);
    shutdown(fd, SHUT_WR);
    while ((n = read(fd, buf, cap)) > 0) put(out, buf, n);
    close(out);
    rename("/tmp/late.part", "/tmp/late");
  } else {
    while (read(fd, buf, cap) > 0);
    put(fd, "ok\n", 3);
  }
  shutdown(fd, SHUT_WR);
  close(fd);
  free(buf);
  return NULL;
}

static void *listener(void *arg) {
  int port = (int)(intptr_t)arg, one = 1;
  struct sockaddr_vm vm = {.svm_family = AF_VSOCK, .svm_port = port, .svm_cid = VMADDR_CID_ANY};
  struct sockaddr_in in = {.sin_family = AF_INET, .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
  int tcp = port == TCP_ECHO, s = socket(tcp ? AF_INET : AF_VSOCK, SOCK_STREAM, 0);
  setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  if (bind(s, tcp ? (void *)&in : (void *)&vm, tcp ? sizeof in : sizeof vm) || listen(s, 1024)) _exit(1);
  for (;;) {
    int fd = accept(s, NULL, NULL);
    pthread_t t;
    if (fd < 0) continue;
    if (pthread_create(&t, NULL, serve, (void *)(((intptr_t)fd << 16) | port))) close(fd);
    else pthread_detach(t);
  }
}

int main(void) {
  int ports[] = {ECHO, WHOLE, GUEST_CLOSES, SINK, TCP_ECHO};
  pthread_t t;
  signal(SIGPIPE, SIG_IGN);
  for (int i = 0; i < 5; i++) pthread_create(&t, NULL, listener, (void *)(intptr_t)ports[i]);
  pause();
}
