package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/rpc"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	originCPUs      = 2
	originMemoryMiB = 2048
	spanStartup     = 15 * time.Minute
	// A replaced Span ends when its jobs do, or after this.
	finishWithin = time.Hour
	// Providers end every guest after this.
	spanLifetime = 8 * time.Hour
	loadMaxAge   = 20 * time.Second
	resultsKept  = 30 * time.Second
	rpcTimeout   = 10 * time.Second
)

//go:embed span-agent.mjs
var spanAgent string

// spanConfig is everything that decides what a live Span runs. A change to any of it opens a new Span.
type spanConfig struct {
	SetID int `json:"setId"`
	// Fabric and Home pick the build and the enrollment that open the Span. A Fabric update changes them.
	Fabric    string   `json:"fabric"`
	Home      string   `json:"home"`
	Image     string   `json:"image"`
	Origin    string   `json:"origin"`
	Members   []string `json:"members"`
	CPUs      int      `json:"cpus"`
	MemoryMiB int      `json:"memoryMiB"`
}

// runnerCommand runs one single-use runner on a member. It reads a tar of the registration files on stdin, gets the
// runner's name as a last argument for process listings, and exits when the runner has.
var runnerCommand = []string{"/usr/local/bin/fabric-job", "--memory-mib", strconv.Itoa(runnerMemoryMiB),
	// Test runners start one process per core. With all 32 cores in sight, one job used up its memory limit in 30 seconds.
	"--cpus", strconv.Itoa(runnerCPUs),
	// Parts of the suite refuse an overlay, so these are directly on the work disk.
	"--disk", "/home/runner/_work", "--disk", "/home/runner/.cache", "--", "/opt/fabric-ci/listen.sh"}

func (c spanConfig) valid() bool {
	names := append([]string{c.Origin}, c.Members...)
	slices.Sort(names)
	return filepath.IsAbs(c.Fabric) && filepath.IsAbs(c.Home) && imageID.MatchString(c.Image) &&
		len(c.Members) > 0 && names[0] != "" && len(slices.Compact(names)) == len(c.Members)+1 &&
		c.CPUs > 0 && c.MemoryMiB > 0
}

// generation is one live Span as saved when it was opened. Its members are the configured ones that were ready then.
type generation struct {
	Config   spanConfig
	Platform string
	Runner   []string
	Members  []string
	Opened   time.Time
	Builds   map[string]string // The Fabric version of each machine's provider then.
	// Recipe identifies everything about the Span but the members that were ready.
	Recipe string
}

func newGeneration(c spanConfig, platform string, runner []string) generation {
	g := generation{Config: c, Platform: platform, Runner: runner, Members: c.Members}
	recipe, _ := json.Marshal(append(g.args(), c.Fabric, c.Home))
	g.Recipe = fmt.Sprintf("%x", sha256.Sum256(recipe))
	return g
}

func (g generation) args() []string {
	args := []string{"span", "--image", g.Config.Image, "--platform", g.Platform, "--user", "0:0", "--network", "direct",
		"--stdin", "--deadline", "15m", "--provider", g.Config.Origin, "--origin", g.Config.Origin,
		"--origin-cpus", strconv.Itoa(originCPUs), "--origin-memory-mib", strconv.Itoa(originMemoryMiB),
		"--cpus", strconv.Itoa(g.Config.CPUs), "--memory-mib", strconv.Itoa(g.Config.MemoryMiB)}
	for _, member := range g.Members {
		args = append(args, "--provider", member)
	}
	runner, _ := json.Marshal(g.Runner)
	args = append(args, "--", "node", "--input-type=module", "-e", spanAgent, "--", string(runner),
		strconv.FormatInt(finishWithin.Milliseconds(), 10))
	return append(args, g.Members...)
}

func fabricCommand(ctx context.Context, c spanConfig, args ...string) *exec.Cmd {
	cmd := command(ctx, c.Fabric, args...)
	cmd.Env = append(cmd.Env, "FABRIC_HOME="+c.Home)
	return cmd
}

// MemberLoad is what one member's own kernel measured over the last two seconds.
type MemberLoad struct {
	Name                    string
	CPUs                    int
	Idle, Waiting           float64 // CPUs with nothing to do, and CPUs with nothing to do until the disk answers.
	MemoryMiB, AvailableMiB int
	At                      time.Time
}

// SpanJob is one runner. It stays listed after it ends until the dispatcher has recorded the end.
type SpanJob struct {
	Member     string
	Started    time.Time
	Done, Lost bool // Lost means the runner died with its member or was killed.
	Code       int
	Tail       string // The end of the runner's own output.
}

type SpanStatus struct {
	Ready    bool // Set by the first measurement, so a ready Span always knows a member.
	Draining bool
	Loads    map[string]MemberLoad
	Jobs     map[string]SpanJob
}

type StartRequest struct {
	ID     string `json:"id"`
	Member string `json:"member"`
	Stdin  []byte `json:"stdin"`
}

// SpanHost owns one live Span and outlives the dispatcher that opened it.
type SpanHost struct {
	mu     sync.Mutex
	status SpanStatus
	orders sync.Mutex
	agent  io.Writer
}

func newSpanHost(agent io.Writer) *SpanHost {
	return &SpanHost{agent: agent, status: SpanStatus{Loads: map[string]MemberLoad{}, Jobs: map[string]SpanJob{}}}
}

func (h *SpanHost) order(value any) error {
	h.orders.Lock()
	defer h.orders.Unlock()
	return json.NewEncoder(h.agent).Encode(value)
}

func (h *SpanHost) Status(_ struct{}, reply *SpanStatus) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	data, err := json.Marshal(h.status)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, reply)
}

// Start places one runner. A repeated request for the same runner starts nothing.
func (h *SpanHost) Start(request StartRequest, _ *struct{}) error {
	h.mu.Lock()
	_, known := h.status.Jobs[request.ID]
	_, open := h.status.Loads[request.Member]
	open = open && !h.status.Draining
	if !known && open {
		h.status.Jobs[request.ID] = SpanJob{Member: request.Member, Started: time.Now()}
	}
	h.mu.Unlock()
	if known {
		return nil
	}
	if !open {
		return errors.New("the live Span takes no runner on " + request.Member)
	}
	return h.order(map[string]StartRequest{"start": request})
}

func (h *SpanHost) Forget(id string, _ *struct{}) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.status.Jobs[id].Done {
		delete(h.status.Jobs, id)
	}
	return nil
}

func (h *SpanHost) Drain(_ struct{}, _ *struct{}) error {
	h.mu.Lock()
	h.status.Draining = true
	h.mu.Unlock()
	return h.order(map[string]bool{"drain": true})
}

func (h *SpanHost) read(reports io.Reader) error {
	scanner := bufio.NewScanner(reports)
	for scanner.Scan() {
		var report struct {
			Load *MemberLoad
			Gone string
			Exit *struct {
				ID, Tail string
				Code     *int
			}
		}
		if err := json.Unmarshal(scanner.Bytes(), &report); err != nil {
			return errors.New("invalid report from the Span's origin")
		}
		h.mu.Lock()
		if report.Load != nil {
			h.status.Ready = true
			report.Load.At = time.Now()
			h.status.Loads[report.Load.Name] = *report.Load
		}
		if report.Gone != "" {
			delete(h.status.Loads, report.Gone)
		}
		if report.Exit != nil {
			job := h.status.Jobs[report.Exit.ID]
			job.Done, job.Lost, job.Tail = true, report.Exit.Code == nil, report.Exit.Tail
			if !job.Lost {
				job.Code = *report.Exit.Code
			}
			h.status.Jobs[report.Exit.ID] = job
		}
		h.mu.Unlock()
	}
	return scanner.Err()
}

// holdSpan runs one Span to its end. The lock that marks it alive is inherited from the dispatcher as descriptor 3.
func holdSpan(ctx context.Context, path string) error {
	syscall.CloseOnExec(3)
	data, err := os.ReadFile(path + ".json")
	var g generation
	if err != nil || json.Unmarshal(data, &g) != nil {
		return errors.New("read the live Span's saved configuration")
	}
	cmd := fabricCommand(ctx, g.Config, g.args()...)
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = time.Minute
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	listener, err := net.Listen("unix", path+".sock")
	if err != nil {
		return err
	}
	defer listener.Close()
	host := newSpanHost(stdin)
	server := rpc.NewServer()
	if err := server.RegisterName("Span", host); err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %s span: %w", g.Config.Fabric, err)
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go server.ServeConn(conn)
		}
	}()
	readErr := host.read(stdout)
	if readErr != nil {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		_, _ = io.Copy(io.Discard, stdout)
	}
	err = errors.Join(readErr, cmd.Wait())
	host.end(ctx)
	return err
}

// end ends every runner still listed as lost and waits a while for the dispatcher to read how each one ended.
func (h *SpanHost) end(ctx context.Context) {
	h.mu.Lock()
	h.status.Ready, h.status.Draining = true, true
	clear(h.status.Loads)
	for id, job := range h.status.Jobs {
		if !job.Done {
			job.Done, job.Lost = true, true
			h.status.Jobs[id] = job
		}
	}
	h.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, resultsKept)
	defer cancel()
	for ctx.Err() == nil {
		h.mu.Lock()
		left := len(h.status.Jobs)
		h.mu.Unlock()
		if left == 0 {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// heldSpan is a generation whose holder is alive. Its status is missing while the holder does not answer.
type heldSpan struct {
	generation
	name   string
	status *SpanStatus
}

func (s heldSpan) ready() bool { return s.status != nil && s.status.Ready }

// spanDir keeps the live Spans of one architecture. A Span is alive while its holder keeps NAME.lock.
type spanDir string

var spanName = regexp.MustCompile(`^span-[0-9]{17}$`)

func (d spanDir) call(name, method string, request, reply any) error {
	conn, err := net.DialTimeout("unix", filepath.Join(string(d), name+".sock"), rpcTimeout)
	if err != nil {
		return err
	}
	if err := conn.SetDeadline(time.Now().Add(rpcTimeout)); err != nil {
		conn.Close()
		return err
	}
	client := rpc.NewClient(conn)
	defer client.Close()
	return client.Call("Span."+method, request, reply)
}

// list returns the live Spans, oldest first, and clears the files of the ended ones.
func (d spanDir) list() ([]heldSpan, error) {
	files, err := filepath.Glob(filepath.Join(string(d), "span-*.json"))
	if err != nil {
		return nil, err
	}
	var held []heldSpan
	for _, file := range files {
		path := strings.TrimSuffix(file, ".json")
		s := heldSpan{name: filepath.Base(path)}
		if !spanName.MatchString(s.name) {
			continue
		}
		if ended, err := lock(path + ".lock"); err == nil {
			err = errors.Join(removeAll(path+".sock", file, path+".lock"), ended.Close())
			if err != nil {
				return nil, err
			}
			continue
		} else if !errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, err
		}
		data, err := os.ReadFile(file)
		if err != nil || json.Unmarshal(data, &s.generation) != nil {
			// The holder has read it. Without a recipe the Span is replaced as soon as another can open.
			opened, _ := time.Parse("20060102150405.000", s.name[5:19]+"."+s.name[19:])
			s.generation = generation{Opened: opened}
			if err := setAside(file); err != nil {
				return nil, err
			}
			if err := writePrivate(file, s.generation); err != nil {
				return nil, errors.New("save a live Span's configuration")
			}
		}
		var status SpanStatus
		if d.call(s.name, "Status", struct{}{}, &status) == nil {
			s.status = &status
		}
		held = append(held, s)
	}
	return held, nil
}

func removeAll(paths ...string) error {
	for _, path := range paths {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// open starts a holder in a session of its own, so it keeps the Span when this process stops.
func (d spanDir) open(g generation) error {
	path := filepath.Join(string(d), "span-"+strings.Replace(g.Opened.UTC().Format("20060102150405.000"), ".", "", 1))
	held, err := lock(path + ".lock")
	if err != nil {
		return err
	}
	defer held.Close()
	if err := writePrivate(path+".json", g); err != nil {
		return err
	}
	program, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(program, "span", path)
	cmd.ExtraFiles = []*os.File{held}
	cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func (d spanDir) start(name string, request StartRequest) error {
	return d.call(name, "Start", request, new(struct{}))
}

func (d spanDir) forget(name, id string) error { return d.call(name, "Forget", id, new(struct{})) }

func (d spanDir) drain(name string) error { return d.call(name, "Drain", struct{}{}, new(struct{})) }

// hostLoad is what a provider reports about its whole machine, other guests included.
type hostLoad struct {
	Name, State      string
	Version          string // Missing while the provider is unreachable.
	Backends         []string
	Cores            int
	HostCPUPercent   *int
	HostAvailableMiB *int
	FreeMemoryMiB    *int // For another guest.
}

// open is false for a machine that is unreachable, paused or under pressure. Its provider then offers no backend.
func (h hostLoad) open() bool { return h.State == "ready" && slices.Contains(h.Backends, "native-vm") }

type hostSnapshot struct {
	at       time.Time
	machines map[string]hostLoad
}

// members names the configured members that have room for a guest now, because a Span opens only once all of its members
// have started. There are none while the origin cannot hold its own.
func (s hostSnapshot) members(c spanConfig, now time.Time) []string {
	if now.Sub(s.at) >= hostMaxAge || !s.machines[c.Origin].open() {
		return nil
	}
	return slices.DeleteFunc(slices.Clone(c.Members), func(name string) bool {
		host := s.machines[name]
		return !host.open() || host.FreeMemoryMiB != nil && *host.FreeMemoryMiB < c.MemoryMiB
	})
}

// builds names the Fabric version of each provider under a Span that reports one.
func (s hostSnapshot) builds(g generation) map[string]string {
	builds := map[string]string{}
	for _, name := range append([]string{g.Config.Origin}, g.Members...) {
		if version := s.machines[name].Version; version != "" {
			builds[name] = version
		}
	}
	return builds
}

func readHosts(ctx context.Context, c spanConfig) (hostSnapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	at := time.Now()
	data, err := fabricCommand(ctx, c, "status", "--json").Output()
	var status struct{ Machines []hostLoad }
	if err != nil || json.NewDecoder(bytes.NewReader(data)).Decode(&status) != nil {
		return hostSnapshot{}, errors.New("Fabric status failed")
	}
	machines := map[string]hostLoad{}
	for _, machine := range status.Machines {
		machines[machine.Name] = machine
	}
	return hostSnapshot{at, machines}, nil
}

// hostWatch keeps the last reading, so a slow provider never holds up the dispatcher.
type hostWatch struct{ last atomic.Pointer[hostSnapshot] }

func (w *hostWatch) read() hostSnapshot {
	if last := w.last.Load(); last != nil {
		return *last
	}
	return hostSnapshot{}
}

func (w *hostWatch) follow(ctx context.Context, c spanConfig) {
	ticker := time.NewTicker(hostMaxAge / 4)
	defer ticker.Stop()
	for {
		if snapshot, err := readHosts(ctx, c); err == nil {
			w.last.Store(&snapshot)
		} else if ctx.Err() == nil {
			log.Print(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
