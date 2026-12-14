package main

import (
	"bufio"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

// loadReadInterval is the longest one reading of the guest's load serves placement decisions.
const loadReadInterval = 25 * time.Millisecond

// localExec is a process the supervisor kept here by load. It is tracked until it exits so that the cost model can
// learn how long its family runs. It carries no load: the guest's own reading does that.
type localExec struct {
	watch    int32
	family   uint64
	started  time.Time
	declared bool // the process runs a declared heavy job
}

func readRunnable() (int, bool) {
	data, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return 0, false
	}
	return parseRunnable(data)
}

// parseRunnable reads the count of runnable tasks from the fourth field of /proc/loadavg, "running/total". The kernel
// counts every runnable thread in the guest, whether or not the supervisor tracks it, and the count can exceed the vCPUs.
// It includes the reading thread, which is running while it reads, so that one is taken off.
func parseRunnable(data []byte) (int, bool) {
	fields := strings.Fields(string(data))
	if len(fields) < 4 {
		return 0, false
	}
	running, _, found := strings.Cut(fields[3], "/")
	n, err := strconv.Atoi(running)
	if !found || err != nil || n < 1 {
		return 0, false
	}
	return n - 1, true
}

// refreshLoad takes a new reading of the guest's runnable tasks when the last one is older than loadReadInterval. It
// reads only for an exec that reaches a placement decision with a peer announced, so an idle origin reads nothing. The
// reading replaces the count of processes this supervisor kept here before it began, because a process kept a moment ago
// has begun to run by the reading and the reading then includes it. A process kept while the reading was being taken may
// not be in it, so it counts until the next one. The reading drops keepings by their number and not by pid, because a pid
// kept before it began can name another process by the time it returns. A reading that a newer claim has overtaken is
// discarded.
func (s *supervisor) refreshLoad(now time.Time, read func() (int, bool)) {
	m := s.m
	m.mu.Lock()
	if m.capacity <= 0 || !s.readAt.IsZero() && now.Sub(s.readAt) < loadReadInterval {
		m.mu.Unlock()
		return
	}
	// Claim the interval so that concurrent inspections do not read again.
	s.readAt = now
	seen := s.keptSeq
	m.mu.Unlock()
	runnable, ok := read()
	if !ok {
		return
	}
	m.mu.Lock()
	if s.readAt.Equal(now) {
		s.runnable = runnable
		for tgid, seq := range s.kept {
			if seq <= seen {
				delete(s.kept, tgid)
			}
		}
	}
	m.mu.Unlock()
}

// maxEnvironRead bounds how much of a process's start environment is read to find its hint.
const maxEnvironRead = 4 << 20

// startCostEntry returns the first FABRIC_SPAN_COST entry in the environment tgid started with, which
// /proc/PID/environ keeps for the life of the process. The entry is empty when there is none, and the second result
// is false when the file cannot be read in full.
func startCostEntry(tgid int) (string, bool) {
	f, err := os.Open("/proc/" + strconv.Itoa(tgid) + "/environ")
	if err != nil {
		return "", false
	}
	defer f.Close()
	limited := &io.LimitedReader{R: f, N: maxEnvironRead}
	r := bufio.NewReaderSize(limited, 64<<10)
	for {
		entry, err := r.ReadString(0)
		if strings.HasPrefix(entry, costPrefix) {
			return strings.TrimSuffix(entry, "\x00"), true
		}
		if err == io.EOF {
			return "", limited.N > 0
		}
		if err != nil {
			return "", false
		}
	}
}

// loadReportInterval is how often a member that runs processes for the origin reads its own load, and so the most often
// it reports.
const loadReportInterval = 100 * time.Millisecond

// startReports starts the member's load reports if they are not running. The caller holds m.mu. Only a member that
// receives processes from the origin reports, and it stops once it runs none and has reported no load.
func (m *member) startReports() {
	if m.reporting || m.sup != nil {
		return
	}
	m.reporting = true
	ticker := time.NewTicker(loadReportInterval)
	go func() {
		defer ticker.Stop()
		m.reportLoad(readRunnable, ticker.C)
	}()
}

// startedSpawns is how many spawns, counted in the order this member received them, have all started or failed to
// start, so that a reading taken now shows each of them if it still runs. The caller holds m.mu.
func (m *member) startedSpawns() int {
	started := m.spawns
	for n := range m.unstarted {
		started = min(started, n-1)
	}
	return started
}

// reportLoad reads the member's load on each tick and sends a report when the reading or the count of started spawns differs
// from the last one. The first read waits one tick, so that a process just sent has started to run by then. It returns when the member runs no process and
// its last report was zero, so an idle span sends nothing.
func (m *member) reportLoad(read func() (int, bool), ticks <-chan time.Time) {
	for range ticks {
		// A spawn that started before the reading began is in it if it still runs. Counting after the reading would
		// claim processes the reading did not see.
		m.mu.Lock()
		started := m.startedSpawns()
		m.mu.Unlock()
		n, ok := read()
		m.mu.Lock()
		if ok && (n != m.reported || started != m.reportedStarted) {
			m.reported, m.reportedStarted = n, started
			m.toHub.push(Load{Running: n, Started: started})
		}
		if len(m.routes) == 0 && m.reported == 0 {
			m.reporting = false
			m.mu.Unlock()
			return
		}
		m.mu.Unlock()
	}
}
