package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSeedCopiesWhatTheTargetLacks(t *testing.T) {
	src, dst := t.TempDir(), t.TempDir()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.WriteFile(filepath.Join(src, ".profile"), []byte("image"), 0o640))
	must(os.Mkdir(filepath.Join(src, ".config"), 0o700))
	must(os.WriteFile(filepath.Join(src, ".config", "tool"), []byte("setting"), 0o600))
	must(os.Symlink(".profile", filepath.Join(src, "link")))
	must(os.WriteFile(filepath.Join(dst, ".profile"), []byte("written by another member"), 0o640))
	must(seed(src, dst))
	for name, want := range map[string]string{".profile": "written by another member", ".config/tool": "setting"} {
		got, err := os.ReadFile(filepath.Join(dst, name))
		if err != nil || string(got) != want {
			t.Errorf("%s = %q, %v; want %q", name, got, err, want)
		}
	}
	if info, err := os.Stat(filepath.Join(dst, ".config")); err != nil || info.Mode().Perm() != 0o700 {
		t.Errorf(".config mode %v, %v", info.Mode(), err)
	}
	if link, err := os.Readlink(filepath.Join(dst, "link")); err != nil || link != ".profile" {
		t.Errorf("link = %q, %v", link, err)
	}
}
