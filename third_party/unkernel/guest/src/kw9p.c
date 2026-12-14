// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kw9p: mount a file system the host serves over 9P2000.L on AF_VSOCK
 * (static aarch64 musl), `kwbox 9p` in the base's kw layer (kwbox.c).
 * The host side is js/core/9p.ts (the SDK's vm.mount() and
 * createKernel({ mounts }) run kw9p through kwtty).
 *
 *   kw9p NAME MOUNTPOINT [ro] [mmap|immutable]
 *
 * Creates MOUNTPOINT (and its parents) if missing, refuses one that is
 * already a mount point (EBUSY), connects to the host (CID 2, port 564) and
 * mounts 9p with trans=fd on that socket, source "kw9p:NAME":
 *
 *   trans=fd,rfdno=S,wfdno=S,version=9p2000.L,aname=NAME,
 *   cache=readahead,metatimeout=1000,noxattr,access=client,msize=1048576
 *
 * metatimeout (kernel patch "9p: add metatimeout") lets the guest reuse
 * names and attributes it has looked up for 1 s before it asks the host
 * again; writes still go to the host at each write(2). With mmap the
 * mount uses cache=mmap,directio instead: every lookup, stat, read and
 * write asks the host, so a change another client of the same files
 * finished shows at once, as on a native guest's export mount. cache=none
 * would do the same but refuses a shared writable mmap with EINVAL, which
 * programs such as the Linux build's relacheck need. A mapping's writes
 * reach the host when it is synced or unmapped. The kernel's 9p client
 * holds its own references to the socket, so kw9p exits after the mount;
 * unmounting closes the connection. Exit 0, or 1 with
 * "kw9p: <what>: <error> (errno N)" on stderr (the SDK maps N), 2 for a
 * cache mode this kw9p does not have, 3 for any other bad usage.
 */
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define KW9P_PORT 564
/* Maximum message size of Linux's fd transport, including P9_IOHDRSZ. */
#define KW9P_OPTIONS "noxattr,access=client,msize=1048576"
#define KW9P_CACHE "cache=readahead,metatimeout=1000"
#define KW9P_MMAP "cache=mmap,directio"
#define KW9P_IMMUTABLE "cache=loose,ignoreqv"
#define KW9P_UNKNOWN_MODE 2
#define KW9P_BAD_USAGE 3

static int fail(const char *what, const char *arg)
{
	int e = errno;

	fprintf(stderr, "kw9p: %s%s%s: %s (errno %d)\n", what, arg ? " " : "", arg ? arg : "", strerror(e), e);
	return 1;
}

/* mkdir -p */
static int mkdirs(char *path)
{
	struct stat st;
	char *p;

	for (p = path + 1; *p; p++) {
		if (*p != '/')
			continue;
		*p = 0;
		if (mkdir(path, 0755) && errno != EEXIST)
			return -1;
		*p = '/';
	}
	if (mkdir(path, 0755) && errno != EEXIST)
		return -1;
	if (stat(path, &st))
		return -1;
	if (!S_ISDIR(st.st_mode)) {
		errno = ENOTDIR;
		return -1;
	}
	return 0;
}

int main(int argc, char **argv)
{
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = KW9P_PORT };
	const char *name, *dir, *cache_mode = NULL, *cache = KW9P_CACHE;
	char data[256], source[128], path[4096];
	unsigned long flags = 0;
	struct stat st, pst;
	int s;

	const char *unknown_mode = NULL;
	int i, status = argc < 3 || argc > 5 || !*argv[1] || strchr(argv[1], ',') || strlen(argv[1]) > 64 ||
		    argv[2][0] != '/' || strlen(argv[2]) >= sizeof(path) - 4 ? KW9P_BAD_USAGE : 0;

	for (i = 3; !status && i < argc; i++) {
		if (!strcmp(argv[i], "ro")) {
			if (flags & MS_RDONLY)
				status = KW9P_BAD_USAGE;
			flags |= MS_RDONLY;
		} else if (cache_mode) {
			status = KW9P_BAD_USAGE;
		} else if (!strcmp(argv[i], "mmap") || !strcmp(argv[i], "immutable")) {
			cache_mode = argv[i];
		} else {
			unknown_mode = argv[i];
			status = KW9P_UNKNOWN_MODE;
		}
	}
	if (!status && cache_mode) {
		if (!strcmp(cache_mode, "mmap"))
			cache = KW9P_MMAP;
		else if (flags & MS_RDONLY)
			cache = KW9P_IMMUTABLE;
		else
			status = KW9P_BAD_USAGE;
	}
	if (status == KW9P_UNKNOWN_MODE)
		fprintf(stderr, "kw9p: %s: no such cache mode\n", unknown_mode);
	else if (status)
		fprintf(stderr, "usage: kwbox 9p NAME MOUNTPOINT [ro] [mmap|immutable]\n");
	if (status)
		return status;
	name = argv[1];
	dir = argv[2];

	strcpy(path, dir);
	if (mkdirs(path))
		return fail("mkdir", dir);
	snprintf(path, sizeof(path), "%s/..", dir);
	if (stat(dir, &st) || stat(path, &pst))
		return fail("stat", dir);
	if (st.st_dev != pst.st_dev || st.st_ino == pst.st_ino) {
		errno = EBUSY;
		return fail("already a mount point:", dir);
	}

	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0)
		return fail("socket", NULL);
	if (connect(s, (struct sockaddr *)&a, sizeof(a)))
		return fail("connect to the host's 9p server", NULL);
	snprintf(data, sizeof(data), "trans=fd,rfdno=%d,wfdno=%d,version=9p2000.L,aname=%s,%s," KW9P_OPTIONS, s, s, name, cache);
	snprintf(source, sizeof(source), "kw9p:%s", name);
	if (mount(source, dir, "9p", flags, data))
		return fail("mount", name);
	return 0;
}
