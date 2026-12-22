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

var (
	repositoryName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}$`)
	imageID        = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
)

type pool struct {
	arch, label, platform string
	setID                 int
}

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
	if len(args) != 1 || (args[0] != "provision" && args[0] != "live") {
		return errors.New("usage: fabric-ci-coordinator provision | live")
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return errors.New("cannot find operator home")
	}
	configPath := filepath.Join(home, ".config", "fabric-ci-live.json")
	if args[0] == "provision" {
		return provision(ctx, configPath)
	}
	return live(ctx, configPath, filepath.Join(home, ".local", "share", "fabric-ci", "live-state"))
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}
