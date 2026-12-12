package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"unicode/utf8"

	"golang.org/x/sys/unix"
	"golang.org/x/text/unicode/norm"
)

const (
	workspaceDirectory      = "/workspace"
	workspaceOutput         = "/out"
	workspaceChangesJSON    = ".fabric-changes.json"
	workspaceChangesBlob    = ".fabric-changes.bin"
	maxWorkspaceChangesJSON = 16 << 20
	maxWorkspacePath        = 4096
	workspaceDirectoryFlags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
)

type workspaceEntry struct {
	kind   string
	mode   uint32
	sha256 string
	size   int64
	target string
}

func (entry workspaceEntry) MarshalJSON() ([]byte, error) {
	wire := struct {
		Kind   string  `json:"kind"`
		Mode   *uint32 `json:"mode,omitempty"`
		SHA256 string  `json:"sha256,omitempty"`
		Size   *int64  `json:"size,omitempty"`
		Target string  `json:"target,omitempty"`
	}{Kind: entry.kind}
	switch entry.kind {
	case "file":
		wire.Mode, wire.SHA256, wire.Size = &entry.mode, entry.sha256, &entry.size
	case "directory":
		wire.Mode = &entry.mode
	case "symlink":
		wire.Target = entry.target
	}
	return json.Marshal(wire)
}

type workspaceChange struct {
	Path   string          `json:"path"`
	Before *workspaceEntry `json:"before"`
	After  *workspaceEntry `json:"after"`
}

func validWorkspaceComponent(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 255 &&
		!strings.ContainsAny(name, "/\\\x00") && utf8.ValidString(name) && norm.NFC.IsNormalString(name)
}

func validateWorkspaceSelectors(selectors []string) error {
	selected := make(map[string]bool, len(selectors))
	for _, path := range selectors {
		if len(path) >= maxWorkspacePath || selected[path] {
			return fmt.Errorf("invalid or duplicate workspace selector %q", path)
		}
		selected[path] = true
		for part := range strings.SplitSeq(path, "/") {
			if !validWorkspaceComponent(part) {
				return fmt.Errorf("invalid workspace selector %q", path)
			}
		}
	}
	for _, path := range selectors {
		for end := strings.LastIndexByte(path, '/'); end >= 0; end = strings.LastIndexByte(path[:end], '/') {
			parent := path[:end]
			if selected[parent] {
				return fmt.Errorf("workspace selectors %q and %q overlap", parent, path)
			}
		}
	}
	return nil
}

func openWorkspaceFile(parent int, name string, flags int, mode uint32) (*os.File, error) {
	fd, err := unix.Openat(parent, name, flags, mode)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func openWorkspaceDirectory(path string) (*os.File, error) {
	directory, err := openWorkspaceFile(unix.AT_FDCWD, path, workspaceDirectoryFlags, 0)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return directory, nil
}

func baselineWorkspace(selectors []string, buffer []byte) (map[string]workspaceEntry, error) {
	root, err := openWorkspaceDirectory(workspaceDirectory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	return captureWorkspace(root, selectors, buffer)
}

func collectWorkspaceChanges(output *os.File, selectors []string, before map[string]workspaceEntry, buffer []byte) error {
	root, err := openWorkspaceDirectory(workspaceDirectory)
	if err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	if root != nil {
		defer root.Close()
	}
	return writeWorkspaceChanges(root, output, selectors, before, buffer)
}

func visitIfParentExistsNoFollow(root *os.File, path string, visit func(*os.File, string) error) error {
	parent := root
	defer func() {
		if parent != root {
			parent.Close()
		}
	}()
	for {
		component, rest, hasChild := strings.Cut(path, "/")
		if !hasChild {
			return visit(parent, component)
		}
		next, err := openWorkspaceFile(int(parent.Fd()), component, workspaceDirectoryFlags, 0)
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("open ancestor %q: %w", component, err)
		}
		if parent != root {
			parent.Close()
		}
		parent = next
		path = rest
	}
}

func sameWorkspaceFile(a, b unix.Stat_t) bool {
	return a.Dev == b.Dev && a.Ino == b.Ino && a.Mode == b.Mode && a.Size == b.Size &&
		a.Mtim == b.Mtim && a.Ctim == b.Ctim
}

func readWorkspaceFile(parent int, name string, stat unix.Stat_t, buffer []byte, blob io.Writer) (workspaceEntry, error) {
	if stat.Size < 0 || stat.Size > 1<<53-1 {
		return workspaceEntry{}, errors.New("file size is outside the workspace format")
	}
	file, err := openWorkspaceFile(parent, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return workspaceEntry{}, err
	}
	defer file.Close()
	check := func() error {
		var current unix.Stat_t
		if err := unix.Fstat(int(file.Fd()), &current); err != nil {
			return err
		}
		if !sameWorkspaceFile(stat, current) {
			return errors.New("file changed during capture")
		}
		return nil
	}
	if err := check(); err != nil {
		return workspaceEntry{}, err
	}
	hash := sha256.New()
	var sink io.Writer = hash
	if blob != nil {
		sink = io.MultiWriter(hash, blob)
	}
	n, err := io.CopyBuffer(sink, io.LimitReader(file, stat.Size), buffer)
	if err != nil {
		return workspaceEntry{}, err
	}
	if n != stat.Size {
		return workspaceEntry{}, errors.New("file became shorter during capture")
	}
	if err := check(); err != nil {
		return workspaceEntry{}, err
	}
	return workspaceEntry{kind: "file", mode: uint32(stat.Mode) & 01777, sha256: hex.EncodeToString(hash.Sum(nil)), size: n}, nil
}

func recordWorkspaceTree(parent *os.File, name, path string, allowMissing bool, entries map[string]workspaceEntry, buffer []byte) error {
	fd := int(parent.Fd())
	var stat unix.Stat_t
	if err := unix.Fstatat(fd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		if allowMissing && errors.Is(err, unix.ENOENT) {
			return nil
		}
		return err
	}
	switch stat.Mode & unix.S_IFMT {
	case unix.S_IFREG:
		entry, err := readWorkspaceFile(fd, name, stat, buffer, nil)
		if err != nil {
			return err
		}
		entries[path] = entry
	case unix.S_IFLNK:
		target := buffer[:maxWorkspacePath]
		n, err := unix.Readlinkat(fd, name, target)
		if err != nil {
			return err
		}
		if n == 0 || n == len(target) || !utf8.Valid(target[:n]) {
			return errors.New("symlink target is empty, too long or invalid UTF-8")
		}
		entries[path] = workspaceEntry{kind: "symlink", target: string(target[:n])}
	case unix.S_IFDIR:
		dir, err := openWorkspaceFile(fd, name, workspaceDirectoryFlags, 0)
		if err != nil {
			return err
		}
		defer dir.Close()
		var current unix.Stat_t
		if err := unix.Fstat(int(dir.Fd()), &current); err != nil {
			return err
		}
		if !sameWorkspaceFile(stat, current) {
			return errors.New("directory changed during capture")
		}
		entries[path] = workspaceEntry{kind: "directory", mode: uint32(stat.Mode) & 01777}
		for {
			names, err := dir.Readdirnames(64)
			for _, child := range names {
				relative := path + "/" + child
				if len(relative) >= maxWorkspacePath || !validWorkspaceComponent(child) {
					return fmt.Errorf("invalid workspace entry path %q", relative)
				}
				if err := recordWorkspaceTree(dir, child, relative, false, entries, buffer); err != nil {
					return fmt.Errorf("%q: %w", relative, err)
				}
			}
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return err
			}
		}
	default:
		return errors.New("special files are outside the workspace format")
	}
	return nil
}

func captureWorkspace(root *os.File, selectors []string, buffer []byte) (map[string]workspaceEntry, error) {
	entries := make(map[string]workspaceEntry)
	if root == nil {
		return entries, nil
	}
	for _, path := range selectors {
		err := visitIfParentExistsNoFollow(root, path, func(parent *os.File, name string) error {
			return recordWorkspaceTree(parent, name, path, true, entries, buffer)
		})
		if err != nil {
			return nil, fmt.Errorf("capture workspace selector %q: %w", path, err)
		}
	}
	return entries, nil
}

func writeWorkspaceBlob(root *os.File, path string, expected workspaceEntry, blob io.Writer, buffer []byte) error {
	written := false
	err := visitIfParentExistsNoFollow(root, path, func(parent *os.File, name string) error {
		fd := int(parent.Fd())
		var stat unix.Stat_t
		if err := unix.Fstatat(fd, name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			return err
		}
		if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Size != expected.size {
			return errors.New("file changed before writing its bytes")
		}
		entry, err := readWorkspaceFile(fd, name, stat, buffer, blob)
		if err != nil {
			return err
		}
		if entry != expected {
			return errors.New("file changed before writing its bytes")
		}
		written = true
		return nil
	})
	if err == nil && !written {
		return errors.New("file disappeared before writing its bytes")
	}
	return err
}

func writeWorkspaceChanges(root *os.File, output *os.File, selectors []string, before map[string]workspaceEntry, buffer []byte) (err error) {
	after, err := captureWorkspace(root, selectors, buffer)
	if err != nil {
		return err
	}
	for path, entry := range before {
		if after[path] == entry {
			delete(before, path)
			delete(after, path)
		}
	}
	paths := make([]string, 0, max(len(before), len(after)))
	for path := range before {
		paths = append(paths, path)
	}
	for path := range after {
		if _, exists := before[path]; !exists {
			paths = append(paths, path)
		}
	}
	slices.Sort(paths)

	const create = unix.O_WRONLY | unix.O_CREAT | unix.O_EXCL | unix.O_NOFOLLOW | unix.O_CLOEXEC
	dir := int(output.Fd())
	createBundleFile := func(name string) (*os.File, error) {
		file, err := openWorkspaceFile(dir, name, create, 0644)
		if err != nil {
			return nil, fmt.Errorf("create %s: %w", name, err)
		}
		return file, nil
	}
	manifest, err := createBundleFile(workspaceChangesJSON)
	if err != nil {
		return err
	}
	blob, err := createBundleFile(workspaceChangesBlob)
	defer func() {
		err = errors.Join(err, manifest.Close())
		if blob != nil {
			err = errors.Join(err, blob.Close())
		}
		if err != nil {
			err = errors.Join(err, unix.Unlinkat(dir, workspaceChangesJSON, 0))
			if blob != nil {
				err = errors.Join(err, unix.Unlinkat(dir, workspaceChangesBlob, 0))
			}
		}
	}()
	if err != nil {
		return err
	}
	jsonOutput := bufio.NewWriterSize(manifest, 64<<10)
	blobOutput := bufio.NewWriterSize(blob, 256<<10)
	if _, err := jsonOutput.WriteString("["); err != nil {
		return err
	}
	manifestBytes := len("[]")
	for index, path := range paths {
		change := workspaceChange{Path: path}
		if entry, exists := before[path]; exists {
			change.Before = &entry
		}
		if entry, exists := after[path]; exists {
			change.After = &entry
		}
		encoded, err := json.Marshal(change)
		if err != nil {
			return err
		}
		manifestBytes += len(encoded)
		if index > 0 {
			manifestBytes++
		}
		if manifestBytes > maxWorkspaceChangesJSON {
			return errors.New("workspace change manifest exceeds 16 MiB")
		}
		if index > 0 {
			if err := jsonOutput.WriteByte(','); err != nil {
				return err
			}
		}
		if _, err := jsonOutput.Write(encoded); err != nil {
			return err
		}
		if change.After != nil && change.After.kind == "file" && (change.Before == nil || change.Before.sha256 != change.After.sha256) {
			if err := writeWorkspaceBlob(root, path, *change.After, blobOutput, buffer); err != nil {
				return fmt.Errorf("write workspace change bytes for %q: %w", path, err)
			}
		}
	}
	if err := jsonOutput.WriteByte(']'); err != nil {
		return err
	}
	if err := blobOutput.Flush(); err != nil {
		return err
	}
	if err := jsonOutput.Flush(); err != nil {
		return err
	}
	return errors.Join(manifest.Sync(), blob.Sync())
}

type workspaceEdit struct {
	Path string `json:"path"`
	Data []byte `json:"base64"`
}

func applyWorkspaceEdits(root *os.File, edits []workspaceEdit) error {
	paths := make([]string, len(edits))
	for i, edit := range edits {
		paths[i] = edit.Path
	}
	if err := validateWorkspaceSelectors(paths); err != nil {
		return err
	}
	for _, edit := range edits {
		applied := false
		err := visitIfParentExistsNoFollow(root, edit.Path, func(parent *os.File, name string) error {
			file, err := openWorkspaceFile(int(parent.Fd()), name, unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
			if err != nil {
				return err
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return errors.New("expected regular workspace file")
			}
			if err := file.Truncate(0); err != nil {
				return err
			}
			if _, err := file.Write(edit.Data); err != nil {
				return err
			}
			applied = true
			return file.Close()
		})
		if err != nil {
			return fmt.Errorf("edit %q: %w", edit.Path, err)
		}
		if !applied {
			return fmt.Errorf("missing parent of %q", edit.Path)
		}
	}
	return nil
}
