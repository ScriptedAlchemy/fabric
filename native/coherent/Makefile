CFLAGS ?= -O2 -g -Wall -Wextra -Werror
LDLIBS += -pthread -lfdt -ldl

.PHONY: all check clean
all: fabric-coherent-worker coherent-guest-probe

fabric-coherent-worker: worker.c board.c clock.c coherence.c tlbi.c vcpu.c board.h clock.h coherence.h tlbi.h vcpu.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS)

board-test: board-test.c board.c board.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $(filter %.c,$^) -o $@ $(LDLIBS) -Wl,--wrap=ioctl

coherent-guest-probe: guest-probe.c
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -static -pthread $< -o $@

check: board-test pager-test
	./board-test
	./pager-test

pager-test: pager-test.c coherence.c coherence.h
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $< -o $@ -pthread -ldl -Wl,--wrap=ioctl,--wrap=madvise,--wrap=sendmsg

clean:
	$(RM) fabric-coherent-worker coherent-guest-probe board-test pager-test
