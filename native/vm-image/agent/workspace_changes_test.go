package main

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func workspaceTestDirectory(t *testing.T, name string) *os.File {
	t.Helper()
	directory, err := openWorkspaceDirectory(name)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { directory.Close() })
	return directory
}

func workspaceTestRead(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func workspaceTestMust(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceChangeBundle(t *testing.T) {
	dir := t.TempDir()
	outputDir := t.TempDir()
	root := workspaceTestDirectory(t, dir)
	output := workspaceTestDirectory(t, outputDir)
	setFile := func(path, content string, mode os.FileMode) {
		file := filepath.Join(dir, path)
		workspaceTestMust(t, os.WriteFile(file, []byte(content), mode))
		workspaceTestMust(t, os.Chmod(file, mode))
	}
	workspaceTestMust(t, os.Mkdir(filepath.Join(dir, "tree"), 0755))
	setFile("tree/drop", "gone", 0600)
	setFile("tree/keep", "same", 0600)
	setFile("tree/mode", "", 0600)
	workspaceTestMust(t, os.Symlink("/outside", filepath.Join(dir, "tree/link")))
	setFile("unselected", "stay private", 0600)

	selectors := []string{"tree", "missing/file", "tree-new"}
	workspaceTestMust(t, validateWorkspaceSelectors(selectors))
	buffer := make([]byte, 64<<10)
	before, err := captureWorkspace(root, selectors, buffer)
	workspaceTestMust(t, err)
	workspaceTestMust(t, os.Chmod(filepath.Join(dir, "tree"), os.ModeSticky|0750))
	workspaceTestMust(t, os.Remove(filepath.Join(dir, "tree/drop")))
	workspaceTestMust(t, os.Remove(filepath.Join(dir, "tree/link")))
	workspaceTestMust(t, os.Symlink("../unselected", filepath.Join(dir, "tree/link")))
	setFile("tree/mode", "", 0640)
	setFile("tree-new", "first", 0640)
	setFile("tree/é", "second\x00", 0640)
	setFile("unselected", "still private", 0600)
	workspaceTestMust(t, writeWorkspaceChanges(root, output, selectors, before, buffer))

	want := fmt.Sprintf(`[{"path":"tree","before":{"kind":"directory","mode":493},"after":{"kind":"directory","mode":1000}},
{"path":"tree-new","before":null,"after":{"kind":"file","mode":416,"sha256":"%x","size":5}},
{"path":"tree/drop","before":{"kind":"file","mode":384,"sha256":"%x","size":4},"after":null},
{"path":"tree/link","before":{"kind":"symlink","target":"/outside"},"after":{"kind":"symlink","target":"../unselected"}},
{"path":"tree/mode","before":{"kind":"file","mode":384,"sha256":"%x","size":0},"after":{"kind":"file","mode":416,"sha256":"%x","size":0}},
{"path":"tree/é","before":null,"after":{"kind":"file","mode":416,"sha256":"%x","size":7}}]`,
		sha256.Sum256([]byte("first")), sha256.Sum256([]byte("gone")), sha256.Sum256(nil), sha256.Sum256(nil), sha256.Sum256([]byte("second\x00")))
	if got := workspaceTestRead(t, filepath.Join(outputDir, workspaceChangesJSON)); got != strings.ReplaceAll(want, "\n", "") {
		t.Fatalf("manifest = %s, want %s", got, want)
	}
	if got := workspaceTestRead(t, filepath.Join(outputDir, workspaceChangesBlob)); got != "firstsecond\x00" {
		t.Fatalf("blob = %q", got)
	}
}

func TestWorkspaceChangeBundleEmptyAndExclusive(t *testing.T) {
	for _, conflict := range []string{"", workspaceChangesJSON, workspaceChangesBlob} {
		t.Run(conflict, func(t *testing.T) {
			outputDir := t.TempDir()
			output := workspaceTestDirectory(t, outputDir)
			buffer := make([]byte, 64<<10)
			target := filepath.Join(t.TempDir(), "untouched")
			if conflict != "" {
				workspaceTestMust(t, os.Symlink(target, filepath.Join(outputDir, conflict)))
			}
			err := writeWorkspaceChanges(nil, output, []string{"absent"}, nil, buffer)
			if conflict == "" {
				workspaceTestMust(t, err)
				if got := workspaceTestRead(t, filepath.Join(outputDir, workspaceChangesJSON)); got != "[]" {
					t.Fatalf("empty manifest = %q", got)
				}
				if got := workspaceTestRead(t, filepath.Join(outputDir, workspaceChangesBlob)); got != "" {
					t.Fatalf("empty blob = %q", got)
				}
				return
			}
			if err == nil {
				t.Fatal("overwrote a reserved path")
			}
			entries, err := os.ReadDir(outputDir)
			workspaceTestMust(t, err)
			if len(entries) != 1 || entries[0].Name() != conflict || entries[0].Type() != os.ModeSymlink {
				t.Fatalf("left partial bundle or replaced symlink: %v", entries)
			}
			if _, err := os.Lstat(target); !os.IsNotExist(err) {
				t.Fatalf("followed output symlink: stat = %v", err)
			}
		})
	}
}

func TestWorkspaceSelectionRefusesNonDirectoriesAndSpecialFiles(t *testing.T) {
	dir := t.TempDir()
	root := workspaceTestDirectory(t, dir)
	buffer := make([]byte, 64<<10)
	workspaceTestMust(t, os.Symlink(t.TempDir(), filepath.Join(dir, "link")))
	workspaceTestMust(t, os.WriteFile(filepath.Join(dir, "regular"), nil, 0600))
	workspaceTestMust(t, unix.Mkfifo(filepath.Join(dir, "fifo"), 0600))
	for _, path := range []string{"link/child", "regular/child", "fifo"} {
		if _, err := captureWorkspace(root, []string{path}, buffer); err == nil {
			t.Errorf("captured invalid selection %q", path)
		}
	}
	if entries, err := captureWorkspace(root, []string{"missing/child"}, buffer); err != nil || len(entries) != 0 {
		t.Fatalf("missing ancestor: %v, %v", entries, err)
	}
}

func TestWorkspaceSelectorValidation(t *testing.T) {
	for _, selectors := range [][]string{
		{""}, {"/absolute"}, {"./dot"}, {"dot/../file"}, {"trailing/"}, {"double//slash"},
		{"back\\slash"}, {"nul\x00"}, {"invalid\xff"}, {"e\u0301"}, {strings.Repeat("a", 256)},
		{"one", "one"}, {"one/child", "one"},
	} {
		if err := validateWorkspaceSelectors(selectors); err == nil {
			t.Errorf("accepted %q", selectors)
		}
	}
	workspaceTestMust(t, validateWorkspaceSelectors([]string{"one", "one-child", "é/x"}))
}

func TestWorkspaceEdits(t *testing.T) {
	dir := t.TempDir()
	root := workspaceTestDirectory(t, dir)
	path := filepath.Join(dir, "file")
	workspaceTestMust(t, os.WriteFile(path, []byte("previous"), 0755))
	workspaceTestMust(t, os.Symlink("file", filepath.Join(dir, "link")))
	workspaceTestMust(t, os.Symlink(".", filepath.Join(dir, "parent")))
	for _, name := range []string{"link", "parent/file", "missing/file", "../file", "missing", "file/child"} {
		if applyWorkspaceEdits(root, []workspaceEdit{{Path: name}}) == nil {
			t.Fatal(name)
		}
	}
	if workspaceTestRead(t, path) != "previous" {
		t.Fatal("modified file through link")
	}
	for _, data := range []string{"new\x00", ""} {
		workspaceTestMust(t, applyWorkspaceEdits(root, []workspaceEdit{{Path: "file", Data: []byte(data)}}))
		if workspaceTestRead(t, path) != data {
			t.Fatal("wrong file contents")
		}
	}
}
