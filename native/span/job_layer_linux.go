package main

import (
	"archive/tar"
	"bufio"
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"
)

// A project's setup runs once, in a job of its own on the guest's image. What it changed is kept as a layer, and later
// jobs get that layer read-only between the image and their own writable files.
//
// The store holds each layer as one archive named by its content, and a record that leads from the setup's key to it.
// It outlives the guest. A guest unpacks a layer once, on its work disk. Jobs see neither place.

// layerFormat is part of every key. Raise it when the archive or what a setup sees changes.
const layerFormat = "fabric-layer-1"

const (
	maxSetupBytes = 256 << 20
	// The least recently used layers go when a store holds more than this.
	storeBudget = 64 << 30
	// A guest drops layers no job uses when less than this part of its work disk is free.
	freeDiskPart = 4
	strayAge     = 24 * time.Hour
	setupDir     = "/fabric/setup"
)

type layerSpec struct {
	Store   string   `json:"store"`
	Base    string   `json:"base"`
	Project string   `json:"project"`
	Script  string   `json:"script"`
	Files   []string `json:"files,omitempty"`
	// Timeout ends a setup that takes longer. It is not part of the key.
	Timeout time.Duration `json:"timeout,omitempty"`
}

const setupTimeout = 30 * time.Minute

func (l layerSpec) check() error {
	if l.Store == "" && l.Base == "" && l.Project == "" && l.Script == "" && len(l.Files) == 0 {
		return nil
	}
	if !filepath.IsAbs(l.Store) || !filepath.IsAbs(l.Project) || l.Base == "" || l.Script == "" {
		return errors.New("--setup needs --layers and --project with absolute directories, and --base")
	}
	for _, name := range append([]string{l.Script}, l.Files...) {
		if !filepath.IsLocal(name) || filepath.Clean(name) != name {
			return fmt.Errorf("setup file %q must be a plain path inside the project", name)
		}
	}
	return nil
}

type setupFile struct {
	name       string
	executable bool
	data       []byte
}

// readSetup copies the setup's files once. The key and the setup itself both use these copies.
func readSetup(spec layerSpec) ([]setupFile, error) {
	project, err := os.OpenRoot(spec.Project)
	if err != nil {
		return nil, err
	}
	defer project.Close()
	names := slices.Clone(spec.Files)
	slices.Sort(names)
	names = slices.DeleteFunc(slices.Compact(names), func(name string) bool { return name == spec.Script })
	var files []setupFile
	left := int64(maxSetupBytes)
	for _, name := range append([]string{spec.Script}, names...) {
		if info, err := project.Lstat(name); err != nil {
			return nil, fmt.Errorf("setup file: %w", err)
		} else if !info.Mode().IsRegular() {
			return nil, fmt.Errorf("setup file %s is not a regular file", name)
		}
		file, err := project.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return nil, fmt.Errorf("setup file: %w", err)
		}
		info, err := file.Stat()
		var data []byte
		if err == nil && !info.Mode().IsRegular() {
			err = errors.New("not a regular file")
		}
		if err == nil {
			data, err = io.ReadAll(io.LimitReader(file, left+1))
		}
		file.Close()
		if err != nil {
			return nil, fmt.Errorf("setup file %s: %w", name, err)
		}
		if left -= int64(len(data)); left < 0 {
			return nil, fmt.Errorf("the setup's files hold more than %d MiB", maxSetupBytes>>20)
		}
		files = append(files, setupFile{name, name == spec.Script || info.Mode()&0o100 != 0, data})
	}
	return files, nil
}

// layerKey names everything a setup can depend on besides the network. The script is the first file.
func layerKey(base string, files []setupFile) string {
	hash := sha256.New()
	add := func(data []byte) {
		hash.Write(binary.BigEndian.AppendUint64(nil, uint64(len(data))))
		hash.Write(data)
	}
	for _, text := range []string{layerFormat, runtime.GOARCH, base} {
		add([]byte(text))
	}
	for _, file := range files {
		add([]byte(file.name))
		add([]byte(fmt.Sprint(file.executable)))
		add(file.data)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

// layerRecord is what a key leads to in the store.
type layerRecord struct {
	Digest string    `json:"digest"`
	Bytes  int64     `json:"bytes"`
	Base   string    `json:"base"`
	Script string    `json:"script"`
	Built  time.Time `json:"built"`
}

type layerStore string

func (s layerStore) path(kind, name string) string { return filepath.Join(string(s), kind, name) }

var digestName = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (s layerStore) record(key string) (record layerRecord, found bool) {
	data, err := os.ReadFile(s.path("keys", key))
	found = err == nil && json.Unmarshal(data, &record) == nil && digestName.MatchString(record.Digest)
	return record, found
}

// lockFile takes a lock without blocking in the kernel, whose 9p client would sleep 30 seconds between attempts.
func lockFile(path string, how int, waiting func()) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for first := true; ; first = false {
		err := syscall.Flock(int(file.Fd()), how|syscall.LOCK_NB)
		if err == nil {
			return file, nil
		}
		if err != syscall.EWOULDBLOCK && err != syscall.EINTR {
			file.Close()
			return nil, fmt.Errorf("lock %s: %w", path, err)
		}
		if waiting == nil {
			file.Close()
			return nil, err
		}
		if first {
			waiting()
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// renewLock takes a lock again and again until its file is closed. The store's owner closes files that were idle for 30
// minutes, and their locks go with them. Taking the lock counts as use.
func renewLock(file *os.File, every time.Duration) {
	lock, err := file.SyscallConn()
	if err != nil {
		return
	}
	go func() {
		for range time.Tick(every) {
			if lock.Control(func(fd uintptr) { syscall.Flock(int(fd), syscall.LOCK_EX|syscall.LOCK_NB) }) != nil {
				return
			}
		}
	}()
}

// writeWhole publishes a file by one rename. Two guests that write the same one never mix their bytes, even where they
// share no locks.
func (s layerStore) writeWhole(write func(*os.File) (path string, err error)) error {
	file, err := os.CreateTemp(s.path("blobs", ""), "new-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	path, err := write(file)
	if err = errors.Join(err, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func (s layerStore) writeSmall(kind, name string, data []byte) error {
	return s.writeWhole(func(file *os.File) (string, error) {
		_, err := file.Write(data)
		return s.path(kind, name), err
	})
}

// writeLocal publishes a small file on this guest by one rename, with a temporary of its own.
func writeLocal(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), "new-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err = errors.Join(err, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

// useLayer returns the directory of the setup's layer on this guest and a lock that keeps it there. run performs the
// setup when no guest has done so, and leaves its changes in the directory it returns until done is called.
func useLayer(spec layerSpec, local string, run func([]setupFile, io.Writer) (changes string, done func(), err error)) (string, *os.File, error) {
	files, err := readSetup(spec)
	if err != nil {
		return "", nil, err
	}
	key := layerKey(spec.Base, files)
	store := layerStore(spec.Store)
	for _, dir := range []string{store.path("keys", ""), store.path("blobs", ""), store.path("failed", ""), store.path("logs", ""), store.path("locks", ""), local} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", nil, err
		}
	}
	say := func(text string) { fmt.Fprintf(os.Stderr, "fabric-job: layer %s: %s\n", key[:12], text) }
	tree, lockPath := filepath.Join(local, key), filepath.Join(local, key+".lock")
	before := lastFailure(store, key, tree)
	for {
		used, err := lockFile(lockPath, syscall.LOCK_SH, func() { say("waiting for this guest's copy") })
		if err != nil {
			return "", nil, err
		}
		if _, err := os.Stat(tree); err == nil {
			now := time.Now()
			os.Chtimes(lockPath, now, now)
			os.Chtimes(store.path("keys", key), now, now)
			return tree, used, nil
		}
		used.Close()
		making, err := lockFile(lockPath, syscall.LOCK_EX, func() { say("waiting for this guest's copy") })
		if err != nil {
			return "", nil, err
		}
		if _, err = os.Stat(tree); err != nil {
			err = obtainLayer(store, spec, key, before, files, local, tree, say, run)
		}
		making.Close()
		if err != nil {
			return "", nil, err
		}
	}
}

// obtainLayer unpacks the stored layer at tree, after running the setup if the store has none.
func obtainLayer(store layerStore, spec layerSpec, key, before string, files []setupFile, local, tree string, say func(string),
	run func([]setupFile, io.Writer) (string, func(), error)) error {
	lock, err := lockFile(store.path("locks", key), syscall.LOCK_EX, func() { say("another job runs this setup, waiting for it") })
	if err != nil {
		return err
	}
	defer lock.Close()
	renewLock(lock, 5*time.Minute)
	logPath := store.path("logs", key)
	if record, found := store.record(key); found {
		start := time.Now()
		if err := unpackLayer(store, record, local, tree); err == nil {
			say(fmt.Sprintf("unpacked %d MiB in %.1f s", record.Bytes>>20, time.Since(start).Seconds()))
			return nil
		} else if !errors.Is(err, errBadLayer) {
			return err
		} else {
			say(err.Error() + ", running the setup again")
		}
		if err := os.Remove(store.path("keys", key)); err != nil {
			return err
		}
	}
	if failure := lastFailure(store, key, tree); failure != before {
		log, _ := os.ReadFile(logPath)
		os.Stderr.Write(log[max(0, len(log)-8192):])
		return fmt.Errorf("the setup this job waited for failed: %s; its log is %s", strings.SplitN(failure, "\n", 3)[1], logPath)
	}
	say("running " + spec.Script)
	record, err := makeLayer(store, spec, key, files, logPath, say, run)
	if err != nil {
		if !errors.Is(err, errCancelled) {
			recordFailure(store, key, tree, err)
		}
		return fmt.Errorf("%w; its log is %s", err, logPath)
	}
	os.Remove(store.path("failed", key))
	os.Remove(tree + ".failed")
	trimStore(store, key, storeBudget)
	return unpackLayer(store, record, local, tree)
}

// makeLayer runs the setup and stores what it changed.
func makeLayer(store layerStore, spec layerSpec, key string, files []setupFile, logPath string, say func(string),
	run func([]setupFile, io.Writer) (string, func(), error)) (layerRecord, error) {
	start := time.Now()
	output := lossyWriter{os.Stderr}
	// In a full store the log stops short and the setup goes on.
	if log, err := os.OpenFile(logPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600); err == nil {
		defer log.Close()
		output = append(output, log)
	}
	changes, done, err := run(files, output)
	if err != nil {
		return layerRecord{}, err
	}
	defer done()
	ran := time.Since(start)
	record, err := packLayer(store, changes)
	if err != nil {
		return record, fmt.Errorf("keep the setup's changes: %w", err)
	}
	record.Base, record.Script, record.Built = spec.Base, spec.Script, time.Now().UTC()
	data, _ := json.Marshal(record)
	if err := store.writeSmall("keys", key, data); err != nil {
		return record, fmt.Errorf("keep the setup's changes: %w", err)
	}
	say(fmt.Sprintf("setup took %.1f s, kept %d MiB in %.1f s", ran.Seconds(), record.Bytes>>20, (time.Since(start) - ran).Seconds()))
	return record, nil
}

// lossyWriter writes to every writer and never fails. A setup whose output nobody read would stop at a full pipe.
type lossyWriter []io.Writer

func (w lossyWriter) Write(p []byte) (int, error) {
	for _, out := range w {
		out.Write(p)
	}
	return len(p), nil
}

// A failed attempt leaves a note for the jobs that wait for it: a random line, then the reason. It is kept in the store
// for other guests, and on this guest's disk in case the store is full. A cancelled attempt says nothing about the next.
func recordFailure(store layerStore, key, tree string, reason error) {
	note := []byte(rand.Text() + "\n" + strings.ReplaceAll(reason.Error(), "\n", " ") + "\n")
	writeLocal(tree+".failed", note)
	_ = store.writeSmall("failed", key, note)
}

// lastFailure changes with every failed attempt that this guest can know of.
func lastFailure(store layerStore, key, tree string) string {
	kept, _ := os.ReadFile(store.path("failed", key))
	own, _ := os.ReadFile(tree + ".failed")
	return string(own) + string(kept)
}

var errCancelled = errors.New("the setup was cancelled")

// spareLauncher makes the kernel end the setup, not this launcher, when they run out of memory. spare is for after the
// setup has started: a child inherits the lowest score its parent may have, and the setup must not have this one. ranOut
// reports whether memory ran out. Without it nobody could tell the jobs that wait.
func spareLauncher() (spare func(), ranOut func() bool, restore func(), err error) {
	dir, err := ownCgroup()
	if err != nil {
		return nil, nil, nil, err
	}
	const score = "/proc/self/oom_score_adj"
	was, err := os.ReadFile(score)
	if err != nil {
		return nil, nil, nil, err
	}
	set := func(whole, own string) error {
		return errors.Join(os.WriteFile(filepath.Join(dir, "memory.oom.group"), []byte(whole), 0), os.WriteFile(score, []byte(own), 0))
	}
	kills := func() string {
		events, _ := os.ReadFile(filepath.Join(dir, "memory.events"))
		_, after, _ := strings.Cut(string(events), "oom_kill ")
		count, _, _ := strings.Cut(after, "\n")
		return count
	}
	before := kills()
	spare = func() { os.WriteFile(score, []byte("-1000"), 0) }
	return spare, func() bool { return kills() != before }, func() { set("1", strings.TrimSpace(string(was))) }, set("0", "0")
}

// runSetup runs the setup as a job of its own, on the image alone. It sees its files and the network, and nothing of the
// job that asked for it: not its environment, input or open files.
func runSetup(jobs string, limits jobSpec, files []setupFile, output io.Writer) (string, func(), error) {
	dir, ids, lock, err := newJobDir(jobs)
	if err != nil {
		return "", nil, err
	}
	done := func() {
		removeJob(dir)
		lock.Close()
	}
	fail := func(err error) (string, func(), error) {
		done()
		return "", nil, err
	}
	spec := jobSpec{MemoryMiB: limits.MemoryMiB, Pids: limits.Pids, User: "0:0", Disks: []string{setupDir}, Cwd: setupDir,
		Command: []string{"./" + files[0].name}, Dir: dir, Setup: true}
	if err := prepareJob(spec, &syscall.Credential{}, ids); err != nil {
		return fail(err)
	}
	if err := ids.asFileOwner(func() error {
		for _, file := range files {
			at, mode := filepath.Join(dir, "store/disk2", file.name), fs.FileMode(0o644)
			if file.executable {
				mode = 0o755
			}
			if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(at, file.data, mode); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return fail(fmt.Errorf("hand the setup its files: %w", err))
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		return fail(err)
	}
	defer reader.Close()
	writer.Chown(int(ids), int(ids))
	copied := make(chan struct{})
	go func() {
		io.Copy(output, reader)
		close(copied)
	}()
	spare, ranOut, restore, err := spareLauncher()
	if err != nil {
		return fail(fmt.Errorf("spare the launcher: %w", err))
	}
	defer restore()
	child, report, err := initCommand(spec, ids)
	if err != nil {
		return fail(err)
	}
	child.Stdout, child.Stderr = writer, writer
	child.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG=C.UTF-8", "DEBIAN_FRONTEND=noninteractive"}
	timeout := cmp.Or(limits.Layer.Timeout, setupTimeout)
	var late atomic.Bool
	var timer *time.Timer
	code, cancelled := superviseInit(child, report.close, spare, func() {
		// Ending the first process of its PID namespace ends all of the setup.
		timer = time.AfterFunc(timeout, func() { late.Store(true); child.Process.Kill() })
	})
	if timer != nil {
		timer.Stop()
	}
	code, ran := report.result(code)
	writer.Close()
	<-copied
	if cancelled != nil {
		return fail(fmt.Errorf("%w: %s", errCancelled, cancelled))
	}
	if late.Load() {
		return fail(fmt.Errorf("the setup ran longer than %s", timeout))
	}
	if ranOut() {
		return fail(fmt.Errorf("the setup ran out of its %d MiB of memory", limits.MemoryMiB))
	}
	if !ran {
		return fail(fmt.Errorf("the setup did not run to its end (%d)", code))
	}
	if code != 0 {
		return fail(fmt.Errorf("the setup exited %d", code))
	}
	// The overlay must be gone before its upper directory is read. Below the mount that maps owners into the job's range
	// are the image's own.
	for _, name := range []string{"root", "store"} {
		if err := syscall.Unmount(filepath.Join(dir, name), 0); err != nil {
			return fail(fmt.Errorf("unmount the setup's %s: %w", name, err))
		}
	}
	return filepath.Join(dir, "store/upper"), done, nil
}

// skippedInLayer are the places every job gets its own of, and the setup's copy of its files.
var skippedInLayer = map[string]bool{"proc": true, "dev": true, "sys": true, "run": true, "tmp": true, "var/tmp": true, "fabric": true,
	"etc/machine-id": true, "etc/resolv.conf": true, "etc/hosts": true}

// keptAttribute picks the extended attributes that mean the same in another overlay.
func keptAttribute(name string) bool {
	return name == "trusted.overlay.opaque" || name == "security.capability" || strings.HasPrefix(name, "user.") || strings.HasPrefix(name, "system.posix_acl_")
}

// A tar record's name cannot hold an equals sign, and an attribute's can.
const attributePrefix = "SCHILY.xattr."

var (
	escapeAttribute   = strings.NewReplacer("%", "%25", "=", "%3D")
	unescapeAttribute = strings.NewReplacer("%25", "%", "%3D", "=")
)

func readAttributes(path string) (map[string]string, error) {
	size, err := syscall.Listxattr(path, nil)
	if size == 0 || err == syscall.ENOTSUP {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	names := make([]byte, size)
	if size, err = syscall.Listxattr(path, names); err != nil {
		return nil, err
	}
	kept := map[string]string{}
	for _, name := range strings.Split(strings.TrimRight(string(names[:size]), "\x00"), "\x00") {
		if !keptAttribute(name) {
			continue
		}
		value := make([]byte, 64<<10)
		size, err := syscall.Getxattr(path, name, value)
		if err != nil {
			return nil, err
		}
		kept[attributePrefix+escapeAttribute.Replace(name)] = string(value[:size])
	}
	return kept, nil
}

// writeLayer writes an overlay's upper directory as a tar. A deleted file is a character device 0:0 in it, as in the
// directory, and a replaced directory keeps its opaque mark. Owners are the image's.
func writeLayer(out io.Writer, root string) error {
	archive := tar.NewWriter(out)
	linked := map[uint64]string{}
	err := filepath.WalkDir(root, func(at string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, err := filepath.Rel(root, at)
		if err != nil {
			return err
		}
		if skippedInLayer[name] {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		stat := info.Sys().(*syscall.Stat_t)
		header := &tar.Header{Format: tar.FormatPAX, Name: name, Mode: int64(stat.Mode & 0o7777), Uid: int(stat.Uid), Gid: int(stat.Gid), ModTime: info.ModTime()}
		first, isLink := linked[stat.Ino]
		switch mode := info.Mode(); {
		case mode.IsDir():
			header.Typeflag = tar.TypeDir
		case isLink:
			header.Typeflag, header.Linkname = tar.TypeLink, first
			return archive.WriteHeader(header)
		case mode.IsRegular():
			header.Typeflag, header.Size = tar.TypeReg, info.Size()
		case mode&fs.ModeSymlink != 0:
			header.Typeflag = tar.TypeSymlink
			if header.Linkname, err = os.Readlink(at); err != nil {
				return err
			}
		case mode&fs.ModeCharDevice != 0 && stat.Rdev == 0:
			header.Typeflag = tar.TypeChar
		case mode&fs.ModeNamedPipe != 0:
			header.Typeflag = tar.TypeFifo
		default:
			return nil // A socket has no listener in another job.
		}
		// Overlayfs links its whiteouts to one inode. Each is written as its own device.
		if stat.Nlink > 1 && !info.IsDir() && header.Typeflag != tar.TypeChar {
			linked[stat.Ino] = name
		}
		if info.IsDir() || info.Mode().IsRegular() {
			if header.PAXRecords, err = readAttributes(at); err != nil {
				return fmt.Errorf("attributes of %s: %w", name, err)
			}
		}
		if err := archive.WriteHeader(header); err != nil || header.Typeflag != tar.TypeReg {
			return err
		}
		file, err := os.Open(at)
		if err != nil {
			return err
		}
		_, err = io.Copy(archive, file)
		return errors.Join(err, file.Close())
	})
	return errors.Join(err, archive.Close())
}

// readLayer unpacks a layer into the directory at path. It trusts nothing about the archive: every name is used below its
// own directory, opened inside path, so a link in the archive cannot lead a later entry out.
func readLayer(in io.Reader, path string) error {
	tree, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer tree.Close()
	parent, err := tree.OpenRoot(".")
	if err != nil {
		return err
	}
	parentName := "."
	defer func() { parent.Close() }()
	type directory struct {
		path string
		at   time.Time
	}
	var directories []directory
	for archive := tar.NewReader(in); ; {
		header, err := archive.Next()
		if err == io.EOF {
			break
		} else if err != nil {
			return err
		}
		if !filepath.IsLocal(header.Name) {
			return fmt.Errorf("unexpected path %q", header.Name)
		}
		// Entries come directory by directory, so one open parent serves many.
		if dir := filepath.Dir(header.Name); dir != parentName {
			next, err := tree.OpenRoot(dir)
			if err != nil {
				return fmt.Errorf("%s: %w", header.Name, err)
			}
			parent.Close()
			parent, parentName = next, dir
		}
		if err := readEntry(archive, header, tree, parent, filepath.Base(header.Name)); err != nil {
			return fmt.Errorf("%s: %w", header.Name, err)
		}
		if header.Typeflag == tar.TypeDir {
			directories = append(directories, directory{header.Name, header.ModTime})
		}
	}
	for _, dir := range slices.Backward(directories) {
		if err := tree.Chtimes(dir.path, dir.at, dir.at); err != nil {
			return err
		}
	}
	return nil
}

func readEntry(archive io.Reader, header *tar.Header, tree, parent *os.Root, name string) error {
	const exclusive = os.O_CREATE | os.O_EXCL
	var file *os.File
	var err error
	switch header.Typeflag {
	case tar.TypeDir:
		if header.Name != "." {
			err = parent.Mkdir(name, 0o700)
		}
		if err == nil {
			file, err = parent.OpenFile(name, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
		}
	case tar.TypeReg:
		if file, err = parent.OpenFile(name, exclusive|os.O_WRONLY, 0o600); err == nil {
			_, err = io.Copy(file, archive)
		}
	case tar.TypeLink:
		return tree.Link(header.Linkname, header.Name)
	case tar.TypeSymlink:
		return errors.Join(parent.Symlink(header.Linkname, name), parent.Lchown(name, header.Uid, header.Gid))
	case tar.TypeChar, tar.TypeFifo: // Only whiteouts are devices, and their number is 0.
		kind := uint32(syscall.S_IFCHR)
		if header.Typeflag == tar.TypeFifo {
			kind = syscall.S_IFIFO
		}
		dir, err := parent.Open(".")
		if err != nil {
			return err
		}
		defer dir.Close()
		if err := syscall.Mknodat(int(dir.Fd()), name, kind|0o600, 0); err != nil {
			return err
		}
		return errors.Join(parent.Lchown(name, header.Uid, header.Gid), parent.Chmod(name, fs.FileMode(header.Mode)&fs.ModePerm),
			parent.Chtimes(name, header.ModTime, header.ModTime))
	default:
		return fmt.Errorf("unexpected entry type %q", header.Typeflag)
	}
	if err != nil {
		if file != nil {
			file.Close()
		}
		return err
	}
	defer file.Close()
	if err := file.Chown(header.Uid, header.Gid); err != nil {
		return err
	}
	for key, value := range header.PAXRecords {
		if attribute, ok := strings.CutPrefix(key, attributePrefix); ok {
			if err := setAttribute(file, unescapeAttribute.Replace(attribute), []byte(value)); err != nil {
				return err
			}
		}
	}
	// A change of owner clears setuid, so the mode comes after it.
	return errors.Join(syscall.Fchmod(int(file.Fd()), uint32(header.Mode)), parent.Chtimes(name, header.ModTime, header.ModTime))
}

func setAttribute(file *os.File, name string, value []byte) error {
	key, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	var data unsafe.Pointer
	if len(value) > 0 {
		data = unsafe.Pointer(&value[0])
	}
	if _, _, errno := syscall.Syscall6(syscall.SYS_FSETXATTR, file.Fd(), uintptr(unsafe.Pointer(key)), uintptr(data), uintptr(len(value)), 0, 0); errno != 0 {
		return fmt.Errorf("attribute %s: %w", name, errno)
	}
	return nil
}

// packLayer stores the changes under the digest of their archive.
func packLayer(store layerStore, changes string) (record layerRecord, err error) {
	err = store.writeWhole(func(file *os.File) (string, error) {
		hash := sha256.New()
		buffer := bufio.NewWriterSize(io.MultiWriter(file, hash), 1<<20)
		if err := errors.Join(writeLayer(buffer, changes), buffer.Flush()); err != nil {
			return "", err
		}
		record.Digest = hex.EncodeToString(hash.Sum(nil))
		record.Bytes, err = file.Seek(0, io.SeekCurrent)
		return store.path("blobs", record.Digest), err
	})
	return record, err
}

var errBadLayer = errors.New("the stored layer is missing or damaged")

// unpackLayer makes tree from the stored archive, whole or not at all.
func unpackLayer(store layerStore, record layerRecord, local, tree string) error {
	makeRoom(local)
	blob, err := os.Open(store.path("blobs", record.Digest))
	if errors.Is(err, os.ErrNotExist) {
		return errBadLayer
	} else if err != nil {
		return err
	}
	defer blob.Close()
	partial := tree + ".new"
	if err := os.RemoveAll(partial); err != nil {
		return err
	}
	if err := os.Mkdir(partial, 0o755); err != nil {
		return err
	}
	hash := sha256.New()
	in := io.TeeReader(bufio.NewReaderSize(blob, 1<<20), hash)
	readErr := readLayer(in, partial)
	_, err = io.Copy(io.Discard, in)
	if err == nil && hex.EncodeToString(hash.Sum(nil)) != record.Digest {
		err = errBadLayer
	} else {
		err = errors.Join(err, readErr)
	}
	if err != nil {
		os.RemoveAll(partial)
		return err
	}
	return os.Rename(partial, tree)
}

// makeRoom removes layers of this guest that no job uses, the longest unused first, while its disk is short of space.
func makeRoom(local string) {
	// A launcher that was killed left what it was unpacking or removing. The lock of its layer is free then.
	for _, suffix := range []string{".new", ".gone"} {
		partial, _ := filepath.Glob(filepath.Join(local, "*"+suffix))
		for _, path := range partial {
			if held, err := lockFile(strings.TrimSuffix(path, suffix)+".lock", syscall.LOCK_EX, nil); err == nil {
				os.RemoveAll(path)
				held.Close()
			}
		}
	}
	locks, _ := filepath.Glob(filepath.Join(local, "*.lock"))
	used := func(path string) time.Time {
		if info, err := os.Stat(path); err == nil {
			return info.ModTime()
		}
		return time.Time{}
	}
	slices.SortFunc(locks, func(a, b string) int { return used(a).Compare(used(b)) })
	for _, path := range locks {
		var disk syscall.Statfs_t
		if syscall.Statfs(local, &disk) != nil || disk.Bavail > disk.Blocks/freeDiskPart {
			return
		}
		// The lock file stays: another job may be about to lock it.
		if held, err := lockFile(path, syscall.LOCK_EX, nil); err == nil {
			tree := strings.TrimSuffix(path, ".lock")
			gone := tree + ".gone"
			if os.Rename(tree, gone) == nil {
				os.RemoveAll(gone)
			}
			held.Close()
		}
	}
}

// trimStore removes the longest unused layers over the budget, and archives that no key leads to. A guest that is
// reading a removed archive keeps its open file.
func trimStore(store layerStore, keep string, budget int64) {
	lock, err := lockFile(store.path("locks", "trim"), syscall.LOCK_EX, nil)
	if err != nil {
		return // Another guest is trimming.
	}
	defer lock.Close()
	type stored struct {
		key    string
		record layerRecord
		used   time.Time
	}
	var layers []stored
	entries, err := os.ReadDir(store.path("keys", ""))
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if record, found := store.record(entry.Name()); err == nil && found && digestName.MatchString(entry.Name()) {
			layers = append(layers, stored{entry.Name(), record, info.ModTime()})
		}
	}
	slices.SortFunc(layers, func(a, b stored) int { return b.used.Compare(a.used) })
	needed := map[string]bool{}
	var total int64
	for _, layer := range layers {
		if !needed[layer.record.Digest] {
			total += layer.record.Bytes
		}
		if total > budget && layer.key != keep {
			os.Remove(store.path("keys", layer.key))
			os.Remove(store.path("logs", layer.key))
			if !needed[layer.record.Digest] {
				total -= layer.record.Bytes
				os.Remove(store.path("blobs", layer.record.Digest))
			}
			continue
		}
		needed[layer.record.Digest] = true
	}
	blobs, _ := os.ReadDir(store.path("blobs", ""))
	for _, blob := range blobs {
		if info, err := blob.Info(); err == nil && !needed[blob.Name()] && time.Since(info.ModTime()) > strayAge {
			os.Remove(store.path("blobs", blob.Name()))
		}
	}
}

// layerUser looks a user up in the layer's own list, if the setup changed it.
func layerUser(tree, name string) (account, error) {
	if root, err := os.OpenRoot(tree); err == nil {
		defer root.Close()
		if info, err := root.Lstat("etc/passwd"); err == nil && info.Mode().IsRegular() {
			if text, err := root.ReadFile("etc/passwd"); err == nil {
				return lookupUserIn(string(text), name)
			}
		}
	}
	return lookupUser(name)
}

// environment is the variables of an /etc/environment file.
func environment(text string) map[string]string {
	variables := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		name, value, ok := strings.Cut(strings.TrimPrefix(strings.TrimSpace(line), "export "), "=")
		if !ok || name == "" || strings.HasPrefix(name, "#") {
			continue
		}
		if n := len(value); n >= 2 && value[0] == value[n-1] && (value[0] == '"' || value[0] == '\'') {
			value = value[1 : n-1]
		}
		variables[name] = value
	}
	return variables
}

// loadEnvironment gives a setup the image's /etc/environment. A variable it already has stays, except PATH.
func loadEnvironment() {
	for name, value := range environment(readRegular("/etc/environment")) {
		if _, set := os.LookupEnv(name); !set || name == "PATH" {
			os.Setenv(name, value)
		}
	}
}

// layerEnvironment is what the setup changed in /etc/environment, as NAME=VALUE: where later jobs' tools are and how to
// use them. A layer holds the file only if the setup wrote it.
func layerEnvironment(tree string) []string {
	root, err := os.OpenRoot(tree)
	if err != nil {
		return nil
	}
	defer root.Close()
	if info, err := root.Lstat("etc/environment"); err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return nil
	}
	text, err := root.ReadFile("etc/environment")
	if err != nil {
		return nil
	}
	return changedEnvironment(readRegular("/etc/environment"), string(text))
}

func changedEnvironment(before, after string) []string {
	image := environment(before)
	var changed []string
	for name, value := range environment(after) {
		if was, ok := image[name]; !ok || was != value {
			if name == "PATH" {
				// Only the directories the setup added.
				had := filepath.SplitList(was)
				value = strings.Join(slices.DeleteFunc(filepath.SplitList(value), func(dir string) bool { return slices.Contains(had, dir) }), ":")
			}
			if value != "" || name != "PATH" {
				changed = append(changed, name+"="+value)
			}
		}
	}
	slices.Sort(changed)
	return changed
}

// applyEnvironment adds what a setup changed to the job's variables. A variable the caller set stays. The setup's
// directories go before the caller's PATH, and none of the caller's is dropped.
func applyEnvironment(changed []string) {
	for _, entry := range changed {
		name, value, _ := strings.Cut(entry, "=")
		current, set := os.LookupEnv(name)
		switch {
		case name == "PATH" && current != "":
			have := filepath.SplitList(current)
			added := slices.DeleteFunc(filepath.SplitList(value), func(dir string) bool { return slices.Contains(have, dir) })
			os.Setenv(name, strings.Join(append(added, have...), ":"))
		case !set:
			os.Setenv(name, value)
		}
	}
}

// readRegular is the text of a small regular file, or nothing. A setup may have left something else there, such as a FIFO
// that nobody writes to.
func readRegular(path string) string {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return ""
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return ""
	}
	text, _ := io.ReadAll(io.LimitReader(file, 1<<20))
	return string(text)
}
