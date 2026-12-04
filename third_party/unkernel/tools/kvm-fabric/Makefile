CFLAGS ?= -O2 -Wall -Wextra -Werror
LDLIBS += -pthread -ldl

.PHONY: all clean
all: cluster-run board-run board-test cluster-probe memory-test vcpu-smoke tlbi-smoke coherence-exec-smoke

cluster-run: cluster-run.c board.c clock.c coherence.c tlbi.c vcpu.c board.h clock.h coherence.h tlbi.h vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS) -lfdt
board-run: board-run.c board.c vcpu.c board.h vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS) -lfdt
board-test: board-test.c board.c board.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS) -lfdt -Wl,--wrap=ioctl
cluster-probe: cluster-probe.c coherence.c memory.c vcpu.c vcpu-probe.S coherence.h memory.h vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c %.S,$^) -o $@ $(LDLIBS)
memory-test: memory-test.c memory.c memory.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS) -Wl,--wrap=ioctl
vcpu-smoke: vcpu-smoke.c vcpu.c vcpu-probe.S vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c %.S,$^) -o $@ $(LDLIBS)
tlbi-smoke: tlbi-smoke.c tlbi.c vcpu.c vcpu.h tlbi.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS)
coherence-exec-smoke: coherence-exec-smoke.c coherence-exec.S coherence.c vcpu.c coherence.h vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c %.S,$^) -o $@ $(LDLIBS)
clean:
	$(RM) cluster-run board-run board-test cluster-probe memory-test vcpu-smoke tlbi-smoke coherence-exec-smoke
