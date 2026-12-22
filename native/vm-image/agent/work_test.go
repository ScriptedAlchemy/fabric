package main

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func superblock(t *testing.T, magic uint16, uuid [16]byte, blocks uint64, logBlockSize uint32) string {
	t.Helper()
	image := make([]byte, 4096)
	super := image[1024:2048]
	binary.LittleEndian.PutUint32(super[0x04:], uint32(blocks))
	binary.LittleEndian.PutUint32(super[0x18:], logBlockSize)
	binary.LittleEndian.PutUint16(super[0x38:], magic)
	binary.LittleEndian.PutUint32(super[0x60:], 0x80)
	copy(super[0x68:], uuid[:])
	binary.LittleEndian.PutUint32(super[0x150:], uint32(blocks>>32))
	path := filepath.Join(t.TempDir(), "disk")
	if err := os.WriteFile(path, image, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCheckExt4AcceptsOnlyTheFilesystemTheHostMade(t *testing.T) {
	uuid := [16]byte{0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef}
	const name = "01234567-89ab-cdef-0123-456789abcdef"
	for _, blocks := range []uint64{16384, 1 << 33} {
		spec := workSpec{Serial: "fabric-work", Bytes: blocks * 4096, Uuid: name}
		if err := checkExt4(superblock(t, 0xef53, uuid, blocks, 2), spec); err != nil {
			t.Fatalf("%d blocks: %v", blocks, err)
		}
	}
	spec := workSpec{Serial: "fabric-work", Bytes: 16384 * 4096, Uuid: name}
	for _, refused := range []struct {
		path, want string
	}{
		{superblock(t, 0, uuid, 16384, 2), "holds no ext4 filesystem"},
		{superblock(t, 0xef53, [16]byte{1}, 16384, 2), "holds filesystem 01000000-0000-0000-0000-000000000000, not " + name},
		{superblock(t, 0xef53, uuid, 8192, 2), "spans 33554432 bytes of 67108864"},
		{superblock(t, 0xef53, uuid, 16384, 0), "spans 16777216 bytes of 67108864"},
	} {
		if err := checkExt4(refused.path, spec); err == nil || !strings.Contains(err.Error(), refused.want) {
			t.Errorf("got %v, want an error containing %q", err, refused.want)
		}
	}
}

func TestEnableExtentsChangesOnlyThatFeature(t *testing.T) {
	path := superblock(t, 0xef53, [16]byte{1}, 16384, 2)
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	want[1024+0x60] |= 0x40
	if err := enableExtents(path); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("the disk differs beyond the extents feature: %v", err)
	}
}

func TestGuestFormatsOnlyWhenTheHostSaysSo(t *testing.T) {
	const name = "01234567-89ab-cdef-0123-456789abcdef"
	for _, spec := range []struct {
		work   workSpec
		format bool
	}{
		{workSpec{Serial: "fabric-work", MadeBy: "host", Uuid: name, BytesPerInode: 8192}, false},
		{workSpec{Serial: "fabric-work", MadeBy: "guest", BytesPerInode: 8192}, true},
	} {
		if format, err := spec.work.guestFormats(); err != nil || format != spec.format {
			t.Errorf("%+v: format %v, %v", spec.work, format, err)
		}
	}
	for _, refused := range []struct {
		work workSpec
		want string
	}{
		{workSpec{Serial: "fabric-work", BytesPerInode: 8192}, "does not say whether its host or this guest makes its filesystem"},
		{workSpec{Serial: "fabric-work", MadeBy: "host", BytesPerInode: 8192}, "does not say whether its host or this guest makes its filesystem"},
		{workSpec{Serial: "fabric-work", MadeBy: "guest", Uuid: name, BytesPerInode: 8192}, "does not say whether its host or this guest makes its filesystem"},
		{workSpec{Serial: "fabric-work", MadeBy: "guest"}, "names no inode spacing"},
	} {
		if format, err := refused.work.guestFormats(); format || err == nil || !strings.Contains(err.Error(), refused.want) {
			t.Errorf("%+v: format %v, %v, want an error containing %q", refused.work, format, err, refused.want)
		}
	}
}
