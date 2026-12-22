package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	cacheInterval = 10 * time.Second
	// One turn takes a sixteenth of the file cache, so an idle guest gives half of it back in two minutes.
	cacheShare   = 16
	cacheMaximum = 1 << 30
	cacheMinimum = 4 << 20
	// Turns to skip once the guest reads evicted pages back.
	cachePause = 6
)

// cacheReturn decides how much file cache the guest gives up each turn.
type cacheReturn struct {
	refaults uint64 // bytes ever read back after eviction
	taken    uint64 // bytes evicted by the last turn
	pause    int
}

// next returns the bytes to evict now. Reading back more than an eighth of the last turn's share means
// that running work still uses this cache.
func (c *cacheReturn) next(file, refaults uint64) uint64 {
	back := refaults - c.refaults
	c.refaults = refaults
	if back > max(c.taken, cacheMinimum)/8 {
		c.pause = cachePause
	}
	c.taken = 0
	if c.pause > 0 {
		c.pause--
		return 0
	}
	if share := min(file/cacheShare, cacheMaximum); share >= cacheMinimum {
		c.taken = share
	}
	return c.taken
}

// cacheUse reads the file cache and the bytes read back after eviction from a cgroup's memory.stat.
func cacheUse(stat string) (file, refaults uint64) {
	for line := range strings.Lines(stat) {
		name, text, _ := strings.Cut(strings.TrimSpace(line), " ")
		value, _ := strconv.ParseUint(text, 10, 64)
		switch name {
		case "active_file", "inactive_file":
			file += value
		case "workingset_refault_file":
			refaults = value * uint64(os.Getpagesize())
		}
	}
	return file, refaults
}

// pagesReported tells whether the host takes back the pages this guest frees. Apple Virtualization does not.
func pagesReported() bool {
	const reporting = 5 // VIRTIO_BALLOON_F_REPORTING
	devices, _ := filepath.Glob("/sys/bus/virtio/drivers/virtio_balloon/virtio*/features")
	for _, path := range devices {
		if bits, _ := os.ReadFile(path); len(bits) > reporting && bits[reporting] == '1' {
			return true
		}
	}
	return false
}

// returnCache evicts the guest's coldest file cache a little at a time. The freed pages reach the host through
// the balloon's page reporting. Only the guest can tell cold cache from cache in use, so the host has no part in it.
func returnCache() {
	if !pagesReported() {
		return
	}
	reclaim, err := os.OpenFile("/sys/fs/cgroup/memory.reclaim", os.O_WRONLY, 0)
	if err != nil {
		logf("file cache stays: %v", err)
		return
	}
	stat, err := os.Open("/sys/fs/cgroup/memory.stat")
	if err != nil {
		logf("file cache stays: %v", err)
		return
	}
	var cache cacheReturn
	buffer := make([]byte, 16<<10)
	for range time.Tick(cacheInterval) {
		n, _ := stat.ReadAt(buffer, 0)
		if bytes := cache.next(cacheUse(string(buffer[:n]))); bytes > 0 {
			// The kernel answers EAGAIN when it could evict only part of it.
			_, _ = reclaim.WriteString(strconv.FormatUint(bytes, 10))
		}
	}
}
