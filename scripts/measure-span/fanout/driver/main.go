// Command fanout-driver drives one fabric-span member over stdin/stdout, as a
// Span hub does. It starts a credit-bound zero stream, warms it past 64 MiB,
// then issues one burst of credential-bearing spawns for one shared file.
package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type frame struct {
	T      string `json:"t"`
	ID     string `json:"id"`
	FD     int    `json:"fd"`
	Data   []byte `json:"data"`
	Status *int   `json:"status"`
	Signal *int   `json:"signal,omitempty"`
	Error  *string
}

type latency struct {
	ID        string  `json:"id"`
	Ms        float64 `json:"spawnToExitMs"`
	StartedAt string  `json:"startedAt"`
	ExitedAt  string  `json:"exitedAt"`
	Status    *int    `json:"status,omitempty"`
	Signal    *int    `json:"signal,omitempty"`
	Error     string  `json:"error,omitempty"`
}

type report struct {
	Version          int                `json:"version"`
	Hostname         string             `json:"hostname"`
	BootID           string             `json:"bootId"`
	MemberCPUs       int                `json:"memberCpus"`
	Spawns           int                `json:"spawns"`
	FanoutStartedAt  string             `json:"fanoutStartedAt"`
	FanoutEndedAt    string             `json:"fanoutEndedAt"`
	FanoutMs         float64            `json:"fanoutMs"`
	SpawnToExitMs    map[string]float64 `json:"spawnToExitMs"`
	SpawnTimesMs     []latency          `json:"spawnTimesMs"`
	Stream           map[string]any     `json:"stream"`
	Failures         []string           `json:"failures"`
	MemberBinary     string             `json:"memberBinary"`
	MemberSHA256     string             `json:"memberSha256,omitempty"`
	Executable       string             `json:"executable"`
	ExecutableSHA256 string             `json:"executableSha256,omitempty"`
}

func sha256File(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func envInt(name string, fallback int) int {
	value := os.Getenv(name)
	if value == "" {
		return fallback
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 {
		return fallback
	}
	return n
}

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: fanout-driver MEMBER_BINARY EXECUTABLE N")
		os.Exit(2)
	}
	binary, executable := os.Args[1], os.Args[2]
	n, err := strconv.Atoi(os.Args[3])
	if err != nil || n < 1 {
		fmt.Fprintln(os.Stderr, "N must be a positive integer")
		os.Exit(2)
	}
	cpus := envInt("FANOUT_CPUS", runtime.NumCPU())

	cmd := exec.Command(binary, "member", "--name", "fanout", "--cpus", strconv.Itoa(cpus))
	cmd.Stderr = os.Stderr
	// When this driver is itself launched under a supervised Span root, the
	// outer seccomp supervisor remains inherited. Keep the nested member and
	// its direct children on the guest where this driver is running so the
	// measurement isolates the member's own frame starter rather than nested
	// placement through the outer Span.
	filtered := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "FABRIC_SPAN=") {
			filtered = append(filtered, entry)
		}
	}
	cmd.Env = append(filtered, "FABRIC_SPAN=local")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		panic(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		panic(err)
	}
	if err := cmd.Start(); err != nil {
		panic(err)
	}

	var writeMu sync.Mutex
	writer := bufio.NewWriter(stdin)
	send := func(value map[string]any) error {
		line, err := json.Marshal(value)
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, err := writer.Write(append(line, '\n')); err != nil {
			return err
		}
		return writer.Flush()
	}

	hello := make(chan struct{})
	warm := make(chan struct{})
	finished := make(chan struct{})
	readerDone := make(chan struct{})
	var mu sync.Mutex
	var fanoutStart, fanoutEnd, lastOut time.Time
	var maxGap time.Duration
	var streamBytes, windowBytes int
	sent := map[string]time.Time{}
	done := map[string]time.Time{}
	statuses := map[string]frame{}
	failures := []string{}
	warmOnce := sync.Once{}
	helloOnce := sync.Once{}
	stopping := false

	go func() {
		defer close(readerDone)
		reader := bufio.NewReaderSize(stdout, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if err != nil {
				mu.Lock()
				if !stopping || err != io.EOF {
					failures = append(failures, fmt.Sprintf("member output ended: %v", err))
				}
				mu.Unlock()
				return
			}
			var f frame
			if json.Unmarshal(line, &f) != nil {
				continue
			}
			now := time.Now()
			mu.Lock()
			switch {
			case f.T == "hello":
				helloOnce.Do(func() { close(hello) })
			case f.ID == "stream" && f.T == "out":
				streamBytes += len(f.Data)
				if !fanoutStart.IsZero() && fanoutEnd.IsZero() {
					windowBytes += len(f.Data)
					from := lastOut
					if from.Before(fanoutStart) {
						from = fanoutStart
					}
					if !from.IsZero() {
						if gap := now.Sub(from); gap > maxGap {
							maxGap = gap
						}
					}
				}
				lastOut = now
				if !stopping {
					_ = send(map[string]any{"t": "credit", "id": "stream", "fd": 1, "bytes": len(f.Data)})
				}
				if streamBytes > 64<<20 {
					warmOnce.Do(func() { close(warm) })
				}
			case f.T == "exit" && f.ID == "stream":
				if !stopping {
					failures = append(failures, "stream exited before shutdown")
				}
			case f.T == "exit":
				if sent[f.ID].IsZero() || !done[f.ID].IsZero() {
					failures = append(failures, f.ID+": unexpected or duplicate exit")
					break
				}
				done[f.ID] = now
				statuses[f.ID] = f
				if f.Error != nil {
					failures = append(failures, f.ID+": "+*f.Error)
				} else if f.Status != nil && *f.Status != 0 {
					failures = append(failures, fmt.Sprintf("%s: status %d", f.ID, *f.Status))
				} else if f.Signal != nil {
					failures = append(failures, fmt.Sprintf("%s: signal %d", f.ID, *f.Signal))
				} else if f.Status == nil {
					failures = append(failures, f.ID+": missing exit status")
				}
				if len(done) == n {
					fanoutEnd = now
					from := lastOut
					if from.Before(fanoutStart) {
						from = fanoutStart
					}
					if !from.IsZero() {
						if gap := now.Sub(from); gap > maxGap {
							maxGap = gap
						}
					}
					close(finished)
				}
			}
			mu.Unlock()
		}
	}()

	await := func(event <-chan struct{}, limit time.Duration, stage string) error {
		timer := time.NewTimer(limit)
		defer timer.Stop()
		select {
		case <-event:
			return nil
		case <-readerDone:
			return fmt.Errorf("member output stopped before %s", stage)
		case <-timer.C:
			return fmt.Errorf("timed out waiting for %s", stage)
		}
	}

	measure := func() error {
		if err := await(hello, 30*time.Second, "member hello"); err != nil {
			return err
		}
		if err := send(map[string]any{"t": "spawn", "id": "stream", "root": "r", "path": "/bin/cat",
			"argv": []string{"cat", "/dev/zero"}, "env": []string{"FABRIC_SPAN=local"}, "cwd": "/", "stdin": "null-device"}); err != nil {
			return err
		}
		if err := await(warm, 90*time.Second, "stream warmup"); err != nil {
			return err
		}
		groups, _ := os.Getgroups()
		groupIDs := make([]uint32, 0, len(groups))
		for _, group := range groups {
			groupIDs = append(groupIDs, uint32(group))
		}
		mu.Lock()
		fanoutStart = time.Now()
		mu.Unlock()
		for i := 0; i < n; i++ {
			id := "p" + strconv.Itoa(i)
			mu.Lock()
			sent[id] = time.Now()
			mu.Unlock()
			if err := send(map[string]any{
				"t": "spawn", "id": id, "root": "r", "path": executable, "argv": []string{executable},
				"env": []string{"FABRIC_SPAN=local", "PATH=/usr/bin:/bin"}, "cwd": "/", "stdin": "null-device",
				"uid": os.Getuid(), "gid": os.Getgid(), "groups": groupIDs, "umask": 0o022,
			}); err != nil {
				return err
			}
		}
		return await(finished, 180*time.Second, "fan-out")
	}

	if err := measure(); err != nil {
		_ = cmd.Process.Kill()
		mu.Lock()
		failures = append(failures, err.Error())
		mu.Unlock()
	}
	mu.Lock()
	stopping = true
	mu.Unlock()
	if err := send(map[string]any{"t": "signal", "id": "stream", "signal": 9}); err != nil {
		mu.Lock()
		failures = append(failures, "stop stream: "+err.Error())
		mu.Unlock()
	}
	_ = stdin.Close()
	if err := await(readerDone, 30*time.Second, "member shutdown"); err != nil {
		_ = cmd.Process.Kill()
		_ = stdout.Close()
		<-readerDone
		failures = append(failures, err.Error())
	}
	if err := cmd.Wait(); err != nil {
		failures = append(failures, "member: "+err.Error())
	}

	latencies := []float64{}
	rows := []latency{}
	for i := 0; i < n; i++ {
		id := "p" + strconv.Itoa(i)
		start := sent[id]
		end := done[id]
		if end.IsZero() {
			failures = append(failures, id+": missing outcome")
			continue
		}
		ms := float64(end.Sub(start).Microseconds()) / 1000
		latencies = append(latencies, ms)
		row := latency{ID: id, Ms: ms, StartedAt: start.UTC().Format(time.RFC3339Nano),
			ExitedAt: end.UTC().Format(time.RFC3339Nano)}
		if st, ok := statuses[id]; ok {
			row.Status = st.Status
			row.Signal = st.Signal
			if st.Error != nil {
				row.Error = *st.Error
			}
		}
		rows = append(rows, row)
	}
	sort.Float64s(latencies)
	sort.Slice(rows, func(i, j int) bool { return rows[i].ID < rows[j].ID })
	quantile := func(p float64) float64 {
		if len(latencies) == 0 {
			return 0
		}
		return latencies[min(len(latencies)-1, int(p*float64(len(latencies))))]
	}
	hostname, _ := os.Hostname()
	bootID, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	out := report{
		Version: 2, Hostname: hostname, BootID: strings.TrimSpace(string(bootID)), MemberCPUs: cpus, Spawns: n,
		FanoutStartedAt: fanoutStart.UTC().Format(time.RFC3339Nano), FanoutEndedAt: fanoutEnd.UTC().Format(time.RFC3339Nano),
		SpawnToExitMs: map[string]float64{
			"min": quantile(0), "p50": quantile(0.5), "p95": quantile(0.95), "max": quantile(1),
		},
		SpawnTimesMs: rows,
		Stream: map[string]any{
			"maxGapMs":          float64(maxGap.Microseconds()) / 1000,
			"mibDuringFanout":   float64(windowBytes) / (1 << 20),
			"streamBytesWarmed": streamBytes,
			"creditWindowBytes": 1 << 20,
		},
		Failures: failures, MemberBinary: binary, MemberSHA256: sha256File(binary),
		Executable: executable, ExecutableSHA256: sha256File(executable),
	}
	if !fanoutEnd.IsZero() {
		out.FanoutMs = float64(fanoutEnd.Sub(fanoutStart).Microseconds()) / 1000
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if len(failures) != 0 {
		fmt.Fprintf(os.Stderr, "fan-out failed: %s\n", strings.Join(failures, "; "))
		os.Exit(1)
	}
}
