package main

import (
	"bytes"
	"os"
	"strconv"
	"strings"
	"time"
)

const loadSampleInterval = 25 * time.Millisecond
const maxLoadSamples = 32

type localExec struct {
	watch   int32
	family  uint64
	started time.Time
	sampled time.Time
	ticks   uint64
	waiting bool
}

type taskLoad struct {
	ticks  uint64
	asleep bool
}

func procLoad(tgid int) taskLoad {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(tgid) + "/stat")
	if err != nil {
		return taskLoad{}
	}
	return parseTaskLoad(data)
}

func parseTaskLoad(data []byte) taskLoad {
	fields := strings.Fields(string(data[bytes.LastIndexByte(data, ')')+1:]))
	if len(fields) < 18 {
		return taskLoad{}
	}
	user, err := strconv.ParseUint(fields[11], 10, 64)
	system, sysErr := strconv.ParseUint(fields[12], 10, 64)
	// The leader can sleep while other threads run. Discount only single-threaded tasks.
	asleep := err == nil && sysErr == nil && fields[17] == "1" && (fields[0] == "S" || fields[0] == "D")
	return taskLoad{ticks: user + system, asleep: asleep}
}

func (s *supervisor) sampleLoad() {
	ticker := time.NewTicker(loadSampleInterval)
	defer ticker.Stop()
	for {
		select {
		case <-s.stopSampling:
			return
		case now := <-ticker.C:
			s.refreshLoad(now, procLoad)
		}
	}
}

func (s *supervisor) refreshLoad(now time.Time, load func(int) taskLoad) {
	type sample struct {
		tgid int
		exec *localExec
	}
	var samples [maxLoadSamples]sample
	n := 0
	m := s.m
	m.mu.Lock()
	canSample := m.capacity > 0 && len(s.local) >= m.cpus
	if !canSample && s.waiting == 0 {
		m.mu.Unlock()
		return
	}
	for tgid, exec := range s.local {
		if exec.waiting && now.Sub(exec.sampled) > 2*loadSampleInterval {
			exec.waiting = false
			s.waiting--
		}
		if n < len(samples) && canSample {
			samples[n] = sample{tgid, exec}
			n++
		}
	}
	m.mu.Unlock()
	for _, sample := range samples[:n] {
		next := load(sample.tgid)
		m.mu.Lock()
		if exec := s.local[sample.tgid]; exec == sample.exec {
			age := now.Sub(exec.sampled)
			waiting := next.asleep && next.ticks == exec.ticks && age > 0 && age <= 2*loadSampleInterval
			if waiting && !exec.waiting {
				s.waiting++
			}
			if !waiting && exec.waiting {
				s.waiting--
			}
			exec.sampled, exec.ticks, exec.waiting = now, next.ticks, waiting
		}
		m.mu.Unlock()
	}
}
