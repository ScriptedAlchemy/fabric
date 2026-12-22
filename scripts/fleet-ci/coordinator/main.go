package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const requestTimeout = 20 * time.Second

// Runner routing reads the same file, so both always agree on the limits.
//
//go:embed slots.json
var slotLimits []byte

var (
	repositoryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}$`)
	imageID        = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type poolConfig struct {
	Image string `json:"image"`
	SetID *int   `json:"setId,omitempty"`
}

type config struct {
	Repository string     `json:"repository"`
	ARM64      poolConfig `json:"arm64"`
	X64        poolConfig `json:"x64"`
}

type pool struct {
	arch, label, platform, image string
	limit, setID                 int
}

func (c config) pools() [2]pool {
	id := func(p poolConfig) int {
		if p.SetID != nil {
			return *p.SetID
		}
		return 0
	}
	var limits map[string]int
	if err := json.Unmarshal(slotLimits, &limits); err != nil {
		panic(err)
	}
	return [2]pool{
		{"arm64", "fabric-jit-arm64", "linux/arm64", c.ARM64.Image, limits["fabric-jit-arm64"], id(c.ARM64)},
		{"x64", "fabric-jit-x64", "linux/amd64", c.X64.Image, limits["fabric-jit-x64"], id(c.X64)},
	}
}

func (p pool) slot(index int) string { return fmt.Sprintf("%s-%d", p.arch, index) }

func readPrivateConfig(path string, c any) error {
	file, err := os.Open(path)
	if err != nil {
		return errors.New("open private configuration")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() > 4096 {
		return errors.New("configuration must be a private mode 0600 JSON file")
	}
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if decoder.Decode(c) != nil || decoder.Decode(new(any)) != io.EOF {
		return errors.New("invalid configuration JSON")
	}
	return nil
}

func validRepository(name string) bool {
	owner, repo, _ := strings.Cut(name, "/")
	return repositoryName.MatchString(name) && !strings.HasSuffix(owner, "-") && !strings.Contains(owner, "--") && repo != "." && repo != ".."
}

func loadConfig(path string, provision bool) (config, error) {
	var c config
	if err := readPrivateConfig(path, &c); err != nil {
		return c, err
	}
	if !validRepository(c.Repository) {
		return c, errors.New("invalid owner/repository")
	}
	for _, p := range []poolConfig{c.ARM64, c.X64} {
		if !imageID.MatchString(p.Image) || (p.SetID == nil && !provision) || (p.SetID != nil && *p.SetID <= 0) {
			return c, errors.New("each pool needs a pinned image ID and a positive set ID after provision")
		}
	}
	if c.ARM64.SetID != nil && c.X64.SetID != nil && *c.ARM64.SetID == *c.X64.SetID {
		return c, errors.New("scale set IDs must be distinct")
	}
	return c, nil
}

func writePrivate(path string, value any) error {
	dir := filepath.Dir(path)
	file, err := os.CreateTemp(dir, ".fabric-ci-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(value)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	parent, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.Sync()
}

func privateDirectory(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return errors.New("state directory must have mode 0700")
	}
	return nil
}

func lock(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func command(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"GH_PROMPT_DISABLED=1"}
	for _, name := range []string{"HOME", "PATH", "FABRIC_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "GH_CONFIG_DIR", "DOCKER_CONFIG"} {
		if value, present := os.LookupEnv(name); present {
			cmd.Env = append(cmd.Env, name+"="+value)
		}
	}
	return cmd
}

func output(ctx context.Context, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	return command(ctx, name, args...).Output()
}

func listenerOwner() (string, error) {
	host, err := os.Hostname()
	if err != nil || host == "" {
		return "", errors.New("cannot establish a stable listener owner")
	}
	return fmt.Sprintf("fabric-ci-%x", sha256.Sum256([]byte(host)))[:34], nil
}

func run(ctx context.Context, args []string) error {
	if len(args) == 2 && args[0] == "span" {
		return holdSpan(ctx, args[1])
	}
	if len(args) == 0 || ((args[0] != "serve" && args[0] != "provision" && args[0] != "live" && args[0] != "provision-live") || len(args) != 1) &&
		(args[0] != "worker" || len(args) != 2) {
		return errors.New("usage: fabric-ci-coordinator provision | serve | worker INSTANCE | provision-live | live")
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return errors.New("cannot find operator home")
	}
	livePath := filepath.Join(home, ".config", "fabric-ci-live.json")
	switch args[0] {
	case "provision-live":
		return provisionLive(ctx, livePath)
	case "live":
		return live(ctx, livePath, filepath.Join(home, ".local", "share", "fabric-ci", "live-state"))
	}
	configPath := filepath.Join(home, ".config", "fabric-ci-jit.json")
	stateDir := filepath.Join(home, ".local", "share", "fabric-ci", "jit-state")
	if err := privateDirectory(stateDir); err != nil {
		return errors.New("open private coordinator state directory")
	}
	if args[0] != "worker" {
		held, err := lock(filepath.Join(stateDir, "coordinator.lock"))
		if err != nil {
			return errors.New("another coordinator or provision command owns the state")
		}
		defer held.Close()
	}
	c, err := loadConfig(configPath, args[0] == "provision")
	if err != nil {
		return err
	}
	pools := c.pools()
	switch args[0] {
	case "provision":
		return provision(ctx, configPath, c)
	case "serve":
		owner, err := listenerOwner()
		if err != nil {
			return err
		}
		serve(ctx, c, owner, stateDir)
		return nil
	case "worker":
		for _, p := range pools {
			for i := 1; i <= p.limit; i++ {
				if args[1] == p.slot(i) {
					return worker(ctx, c.Repository, p, stateDir, args[1])
				}
			}
		}
	}
	return errors.New("unsupported worker instance")
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
