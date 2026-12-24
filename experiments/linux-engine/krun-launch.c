// Experiment glue: boots one VM with libkrun 2.0 from command-line options.
// In a product this would be the libkrun Rust crate called in-process.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <libkrun.h>
#include <linux/landlock.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static bool to_stderr(void *self, KrunStr s) {
  (void)self;
  fwrite(s.data, 1, s.len, stderr);
  return true;
}
static KrunPushStrVtable writer_vtable = KRUN_VTABLE(KrunPushStrVtable, .drop = NULL, .push = to_stderr);
static KrunVtableHandle writer = KRUN_TEMP_OBJ(KRUN_PUSH_STR_TYPE_TAG, &writer_vtable, NULL);

static KrunError err;
static void check(const char *what) {
  if (!err) return;
  fprintf(stderr, "krun-launch: %s: ", what);
  krun_error_message(err, &writer);
  fputc('\n', stderr);
  exit(70);
}

static KrunMmioDeviceManager mmio;
static KrunPciDeviceManager pci;
#define ADD(device)                                                                                \
  do {                                                                                             \
    if (pci) krun_pci_device_manager_add(pci, device);                                             \
    else krun_mmio_device_manager_add(mmio, device);                                               \
  } while (0)

// "path:ro" -> path, true
static bool read_only(char *value) {
  size_t n = strlen(value);
  if (n > 3 && strcmp(value + n - 3, ":ro") == 0) {
    value[n - 3] = 0;
    return true;
  }
  return false;
}

// libkrun has no sandbox of its own. Landlock needs no privileges: after
// `lock`, this process can only open the paths given to `allow`, and no TCP.
#define FILE_READ (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE)
#define FILE_WRITE (LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE)
#define DIR_READ (FILE_READ | LANDLOCK_ACCESS_FS_READ_DIR)
#define ALL_FS ((LANDLOCK_ACCESS_FS_TRUNCATE << 1) - 1)
static int rules = -1;
static void allow(const char *path, bool write) {
  if (rules < 0 || !path) return;
  struct stat st;
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0 || fstat(fd, &st) < 0) { fprintf(stderr, "landlock: skip %s\n", path); return; }
  bool dir = S_ISDIR(st.st_mode);
  struct landlock_path_beneath_attr rule = {
      .allowed_access = dir ? (write ? ALL_FS : DIR_READ) : (write ? FILE_READ | FILE_WRITE : FILE_READ), .parent_fd = fd};
  if (syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0)) { perror(path); exit(71); }
  close(fd);
}
static void lock(void) {
  if (rules < 0) return;
  prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0);
  if (syscall(SYS_landlock_restrict_self, rules, 0)) { perror("landlock"); exit(71); }
  int fd = open("/etc/passwd", O_RDONLY);
  fprintf(stderr, "landlock: active, open /etc/passwd: %s\n", fd < 0 ? strerror(errno) : "ALLOWED");
}

int main(int argc, char **argv) {
  char *kernel = NULL, *initrd = NULL, *cmdline = NULL, *console = NULL;
  uint32_t format = KRUN_KERNEL_FORMAT_ELF, mem = 2048;
  uint8_t mac[6] = {2, 0x41, 0x50, 0, 0, 2};
  int cpus = 2;
  bool acpi = false, tsi = false;
  krun_init_log(-1, KRUN_LOG_LEVEL_WARN, KRUN_LOG_STYLE_NEVER, 0, &err);
  check("log");

  // Transport first: every later option adds a device to it.
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--pci")) pci = krun_pci_device_manager_new();
    if (!strcmp(argv[i], "--acpi")) acpi = true;
    if (!strcmp(argv[i], "--tsi")) tsi = true;
    if (!strcmp(argv[i], "--landlock")) {
      struct landlock_ruleset_attr attr = {
          .handled_access_fs = ALL_FS,
          .handled_access_net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP};
      rules = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
      if (rules < 0) { perror("landlock"); return 71; }
    }
  }
  if (!pci) mmio = krun_mmio_device_manager_new();
  // CID 3, no TSI: the guest must not get sockets on the host.
  KrunVsockDevice vsock = krun_vsock_device_new(3, tsi ? KRUN_TSI_FLAGS_HIJACK_INET : 0, &err);
  check("vsock");

  for (int i = 1; i < argc; i++) {
    char *key = argv[i];
    if (!strcmp(key, "--pci") || !strcmp(key, "--acpi") || !strcmp(key, "--tsi") || !strcmp(key, "--landlock")) continue;
    if (i + 1 >= argc) { fprintf(stderr, "krun-launch: %s needs a value\n", key); return 64; }
    char *value = argv[++i];
    if (!strcmp(key, "--kernel")) kernel = value;
    else if (!strcmp(key, "--initrd")) initrd = value;
    else if (!strcmp(key, "--cmdline")) cmdline = value;
    else if (!strcmp(key, "--console")) console = value;
    else if (!strcmp(key, "--mem")) mem = (uint32_t)atoi(value);
    else if (!strcmp(key, "--cpus")) cpus = atoi(value);
    else if (!strcmp(key, "--format")) {
      if (!strcmp(value, "gz")) format = KRUN_KERNEL_FORMAT_IMAGE_GZ;
      else if (!strcmp(value, "zstd")) format = KRUN_KERNEL_FORMAT_IMAGE_ZSTD;
      else if (!strcmp(value, "bz2")) format = KRUN_KERNEL_FORMAT_IMAGE_BZ2;
      else format = KRUN_KERNEL_FORMAT_ELF;
    } else if (!strcmp(key, "--disk")) {
      bool ro = read_only(value);
      allow(value, !ro);
      KrunBlockDevice d = krun_block_device_new(KRUN_STR(strrchr(value, '/') + 1), KRUN_PATH(value), KRUN_DISK_FORMAT_RAW, &err);
      check("disk");
      krun_block_device_set_read_only(d, ro);
      krun_block_device_set_sync_mode(d, KRUN_SYNC_MODE_FULL);
      ADD(d);
    } else if (!strcmp(key, "--fs")) {
      bool ro = read_only(value);
      char *path = strchr(value, '=');
      *path++ = 0;
      allow(path, !ro);
      KrunFsDevice f = ro ? krun_fs_device_new_read_only(KRUN_STR(value), KRUN_PATH(path), &err)
                          : krun_fs_device_new(KRUN_STR(value), KRUN_PATH(path), &err);
      check("fs");
      // Same as virtiofsd's default; libkrun's own default is 5 seconds.
      krun_fs_device_set_cache_timeouts(f, 1000, 1000, &err);
      check("fs timeouts");
      ADD(f);
    } else if (!strcmp(key, "--vsock")) {
      char *path = strchr(value, '=');
      *path++ = 0;
      krun_vsock_device_add_unix_port(vsock, (uint32_t)atoi(value), KRUN_PATH(path), true);
    } else if (!strcmp(key, "--net-fd")) {
      KrunNetDevice n = krun_net_device_new_unixgram_fd(KRUN_STR("net0"), atoi(value), mac, 0, 0, &err);
      check("net");
      ADD(n);
    } else { fprintf(stderr, "krun-launch: unknown option %s\n", key); return 64; }
  }
  ADD(vsock);

  allow(kernel, false);
  allow(initrd, false);
  allow("/proc", false);
  allow("/sys", false);
  allow("/dev/kvm", true);
  allow("/dev/null", true);
  allow("/dev/urandom", false);
  char *vm_dir = strdup(console);
  *strrchr(vm_dir, '/') = 0;
  allow(vm_dir, true);
  lock();

  int out = open(console, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600), idle[2];
  if (out < 0 || pipe2(idle, O_CLOEXEC) < 0) { perror("console"); return 70; }
  KrunConsoleBuilder cb = krun_console_device_builder();
  KrunTermSize size = {.rows = 24, .cols = 80};
  krun_console_builder_add_inout_port(cb, KRUN_STR("hvc0"), idle[0], out, &size, &err);
  check("console port");
  KrunConsoleDevice con = krun_console_builder_build(cb, &err);
  check("console");
  ADD(con);
  KrunRngDevice rng = krun_rng_device_new(&err);
  check("rng");
  ADD(rng);

  KrunPayload payload = krun_payload_load_external(KRUN_PATH(kernel), format, KRUN_PATH(initrd), KRUN_STR(cmdline), &err);
  check("kernel");
  KrunVmmBuilder b = krun_vmm_builder_new();
  krun_vmm_builder_vcpus(b, (uint8_t)cpus, &err);
  check("vcpus");
  krun_vmm_builder_ram_mib(b, mem, &err);
  check("ram");
  krun_vmm_builder_acpi(b, acpi, &err);
  check("acpi");
  krun_vmm_builder_payload(b, payload);
  if (pci) krun_vmm_builder_devices(b, pci);
  else krun_vmm_builder_devices(b, mmio);
  KrunVmm vmm = krun_vmm_builder_build(b, &err);
  check("build");
  krun_vmm_run_and_exit(vmm, &err);
  check("run");
  return 70;
}
