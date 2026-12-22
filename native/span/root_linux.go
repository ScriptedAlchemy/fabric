package main

import (
	"bufio"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// sealedDirs become read-only where they are mounts of their own. /dev keeps its device nodes usable. /dev/shm,
// its own mount, stays a private tmpfs, because a shared mapping cannot reach another member's kernel.
var sealedDirs = []string{"/", "/run", "/dev"}

const localScratch = "/span-local"

func overlapsLocalScratch(dir string) bool {
	return dir == "/" || dir == localScratch || strings.HasPrefix(dir, localScratch+"/")
}

// sharedDirs are where programs write by convention: each is a directory of the span's shared storage, named by its
// first element, bound over the path in its second. home is the root command user's home directory.
func sharedDirs(home string) [][2]string {
	dirs := [][2]string{{"tmp", "/tmp"}, {"var-tmp", "/var/tmp"}}
	if home != "" && home != "/" {
		dirs = append(dirs, [2]string{"home", home})
	}
	return dirs
}

func sealRoot(ctx context.Context, shared string, user account, diskScratch bool) error {
	if diskScratch {
		if err := os.Mkdir(localScratch, 0o700); errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("%s is reserved for native Span scratch and already exists in the root", localScratch)
		} else if err != nil {
			return err
		}
		if err := os.Chmod(localScratch, 0o777|os.ModeSticky); err != nil {
			return err
		}
		// A bind keeps this directory writable when the enclosing overlay mount is sealed.
		if err := syscall.Mount(localScratch, localScratch, "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", localScratch, err)
		}
	}
	dirs := sharedDirs(user.home)
	for i, dir := range dirs {
		if diskScratch && overlapsLocalScratch(filepath.Clean(dir[1])) {
			return fmt.Errorf("the span's shared %s overlaps reserved %s", dir[1], localScratch)
		}
		if under := exportUnder(dir[1]); under != "" {
			return fmt.Errorf("the export mounted at %s would be hidden by the span's shared %s; mount it elsewhere", under, dir[1])
		}
		if err := os.MkdirAll(dir[1], 0o755); err != nil {
			return err
		}
		// Resolve a home symlink before seeding and mounting. The symlink itself stays in place.
		target, err := filepath.EvalSymlinks(dir[1])
		if err != nil {
			return err
		}
		if diskScratch && overlapsLocalScratch(target) {
			return fmt.Errorf("the span's shared %s resolves to %s and overlaps reserved %s", dir[1], target, localScratch)
		}
		if under := exportUnder(target); target != dir[1] && under != "" {
			return fmt.Errorf("the export mounted at %s would be hidden by the span's shared %s; mount it elsewhere", under, dir[1])
		}
		dirs[i][1] = target
	}
	var published string
	if shared != "" {
		// The first owner of the export's root also owns the files the host creates in it, such as the workspace.
		uid, gid := user.owner()
		if err := os.Chown(shared, uid, gid); err != nil {
			return fmt.Errorf("own %s: %w", shared, err)
		}
		var err error
		published, err = initializeSharedSeeds(ctx, shared, dirs, uid, gid)
		if err != nil {
			return fmt.Errorf("initialize shared directories: %w", err)
		}
	}
	for _, dir := range dirs {
		source := dir[1]
		if shared != "" {
			source = filepath.Join(published, dir[0])
		}
		if err := syscall.Mount(source, dir[1], "", syscall.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s over %s: %w", source, dir[1], err)
		}
	}
	if err := createStubMountPoint(); err != nil {
		return fmt.Errorf("create %s: %w", stubPath, err)
	}
	if diskScratch {
		if err := installJobLauncher(); err != nil {
			return fmt.Errorf("install %s: %w", jobPath, err)
		}
	}
	for _, dir := range sealedDirs {
		if dir != "/" && !mountPoint(dir) {
			continue
		}
		if err := syscall.Mount("", dir, "", syscall.MS_REMOUNT|syscall.MS_BIND|syscall.MS_RDONLY, ""); err != nil {
			return fmt.Errorf("make %s read-only: %w", dir, err)
		}
	}
	return nil
}

// installJobLauncher copies this binary to jobPath, on the guest's own disk.
func installJobLauncher() error {
	self, err := os.Open("/proc/self/exe")
	if err != nil {
		return err
	}
	defer self.Close()
	if err := os.MkdirAll(filepath.Dir(jobPath), 0o755); err != nil {
		return err
	}
	file, err := os.OpenFile(jobPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	_, err = io.Copy(file, self)
	return errors.Join(err, file.Close())
}

// The winner sends one archive. The scratch owner unpacks it outside the export and renames all the trees in together.
func initializeSharedSeeds(ctx context.Context, shared string, dirs [][2]string, uid, gid int) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	published := filepath.Join(shared, "trees")
	owned := filepath.Join(shared, ".seed-owned")
	if err := os.Mkdir(filepath.Join(shared, ".seed-claim"), 0o700); err == nil {
		others, err := deliverSharedSeeds(ctx, shared, dirs, uid, gid)
		if err != nil {
			return "", err
		}
		if err := awaitDirectory(ctx, published); err != nil {
			return "", err
		}
		// The host unpacks every file with the command user's ownership. Correct the rest before any member binds the trees.
		if err := chownSeeds(ctx, published, others); err != nil {
			return "", err
		}
		if err := os.Mkdir(owned, 0o700); err != nil {
			return "", err
		}
	} else if !errors.Is(err, fs.ErrExist) {
		return "", err
	}
	return published, awaitDirectory(ctx, owned)
}

func awaitDirectory(ctx context.Context, name string) error {
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		if info, err := os.Stat(name); err == nil {
			if !info.IsDir() {
				return fmt.Errorf("published seed %s is not a directory", name)
			}
			return nil
		} else if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		}
	}
}

type seedOwner struct {
	path     string
	uid, gid int
}

// chownSeeds sends a few requests at once, because each waits for the export owner.
func chownSeeds(ctx context.Context, published string, owners []seedOwner) error {
	next := make(chan seedOwner)
	failed := make(chan error, 8)
	for range cap(failed) {
		go func() {
			var err error
			for owner := range next {
				if err == nil {
					err = os.Lchown(filepath.Join(published, owner.path), owner.uid, owner.gid)
				}
			}
			failed <- err
		}()
	}
	for _, owner := range owners {
		if ctx.Err() != nil {
			break
		}
		next <- owner
	}
	close(next)
	err := ctx.Err()
	for range cap(failed) {
		err = errors.Join(err, <-failed)
	}
	return err
}

// deliverSharedSeeds sends the trees and returns the entries that uid and gid do not own.
func deliverSharedSeeds(ctx context.Context, shared string, dirs [][2]string, uid, gid int) ([]seedOwner, error) {
	pending := filepath.Join(shared, ".seed-pending")
	file, err := os.OpenFile(pending, os.O_WRONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer os.Remove(pending)
	buffer := bufio.NewWriterSize(file, 256*1024)
	archive, err := gzip.NewWriterLevel(buffer, gzip.BestSpeed)
	if err != nil {
		return nil, errors.Join(err, file.Close())
	}
	var others []seedOwner
	for _, dir := range dirs {
		if err = writeSeedTree(ctx, archive, dir[0], dir[1], func(name string, stat *syscall.Stat_t) {
			if int(stat.Uid) != uid || int(stat.Gid) != gid {
				others = append(others, seedOwner{name, int(stat.Uid), int(stat.Gid)})
			}
		}); err != nil {
			break
		}
	}
	if err = errors.Join(err, archive.Close(), buffer.Flush(), file.Close(), ctx.Err()); err != nil {
		return nil, err
	}
	return others, os.Rename(pending, filepath.Join(shared, ".seed"))
}

// A gzip stream contains JSON lines followed by exactly Size raw bytes for each regular file.
// The reader in packages/cli/src/span-seed.ts owns validation and host filesystem paths.
type seedEntry struct {
	Path   string `json:"path"`
	Kind   string `json:"kind"`
	Mode   uint32 `json:"mode"`
	Size   int64  `json:"size,omitempty"`
	Target string `json:"target,omitempty"`
}

func writeSeedTree(ctx context.Context, out io.Writer, name, source string, sent func(name string, stat *syscall.Stat_t)) error {
	linked := map[[2]uint64]string{}
	encoder := json.NewEncoder(out)
	buffer := make([]byte, 32*1024)
	return filepath.WalkDir(source, func(at string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !utf8.ValidString(at) {
			return fmt.Errorf("invalid UTF-8 seed path %q", at)
		}
		relative, err := filepath.Rel(source, at)
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat := info.Sys().(*syscall.Stat_t)
		record := seedEntry{Path: path.Join(name, relative), Mode: stat.Mode & 0o7777}
		switch {
		case entry.IsDir():
			if relative != "." && mountPoint(at) {
				return fs.SkipDir
			}
			record.Kind = "directory"
		case entry.Type()&fs.ModeSymlink != 0:
			record.Kind = "symlink"
			record.Target, err = os.Readlink(at)
			if err != nil {
				return err
			}
			if !utf8.ValidString(record.Target) {
				return fmt.Errorf("invalid UTF-8 seed link at %q", at)
			}
		case entry.Type().IsRegular():
			key := [2]uint64{stat.Dev, stat.Ino}
			if first, ok := linked[key]; ok {
				record.Kind, record.Target = "hardlink", first
				break
			}
			if stat.Nlink > 1 {
				linked[key] = record.Path
			}
			record.Kind, record.Size = "file", info.Size()
		default:
			return nil
		}
		if record.Kind != "hardlink" {
			sent(record.Path, stat)
		}
		if err := encoder.Encode(record); err != nil || record.Kind != "file" {
			return err
		}
		in, err := os.Open(at)
		if err != nil {
			return err
		}
		written, err := io.CopyBuffer(out, io.LimitReader(seedReader{ctx, in}, record.Size), buffer)
		if err == nil && written != record.Size {
			err = io.ErrUnexpectedEOF
		}
		return errors.Join(err, in.Close())
	})
}

type seedReader struct {
	context.Context
	io.Reader
}

func (r seedReader) Read(p []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

// exportUnder names a 9p mount at or under dir, or is empty.
func exportUnder(dir string) string {
	info, _ := os.ReadFile("/proc/self/mountinfo")
	for _, line := range strings.Split(string(info), "\n") {
		fields := strings.Fields(line)
		dash := slices.Index(fields, "-")
		if dash < 0 || len(fields) <= dash+1 || len(fields) < 5 || fields[dash+1] != "9p" {
			continue
		}
		if at := fields[4]; at == dir || strings.HasPrefix(at, dir+"/") {
			return at
		}
	}
	return ""
}

// mountPoint reports whether dir exists on another file system than its parent.
func mountPoint(dir string) bool {
	var st, parent syscall.Stat_t
	return syscall.Stat(dir, &st) == nil && syscall.Stat(path.Dir(dir), &parent) == nil && st.Dev != parent.Dev
}
