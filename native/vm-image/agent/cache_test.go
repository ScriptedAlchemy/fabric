package main

import (
	"fmt"
	"os"
	"testing"
)

func TestAnIdleGuestGivesItsFileCacheBack(t *testing.T) {
	var cache cacheReturn
	file := uint64(16 << 30)
	for turn := range 90 {
		took := cache.next(file, 0)
		if took > cacheMaximum || took > file/cacheShare {
			t.Fatalf("turn %d takes %d of %d", turn, took, file)
		}
		file -= took
		if turn == 29 && file > 3<<30 {
			t.Fatalf("%d MiB are left after five minutes", file>>20)
		}
	}
	if file > 128<<20 {
		t.Fatalf("%d MiB are left after fifteen minutes", file>>20)
	}
}

func TestCacheInUseStays(t *testing.T) {
	var cache cacheReturn
	const file = 4 << 30
	took := cache.next(file, 0)
	if took != file/cacheShare {
		t.Fatalf("the first turn takes %d", took)
	}
	refaults := took / 4
	for turn := range cachePause {
		if took := cache.next(file, refaults); took != 0 {
			t.Fatalf("turn %d after pages came back takes %d", turn, took)
		}
	}
	if cache.next(file, refaults) == 0 {
		t.Fatal("the guest never tries again")
	}
	if cache.next(file, refaults+took/16) == 0 {
		t.Fatal("a few stray reads stop it")
	}
}

func TestCacheUseCountsFilePagesAndRefaults(t *testing.T) {
	file, refaults := cacheUse("file 900\nfile_mapped 5\ninactive_file 300\nactive_file 200\nworkingset_refault_anon 9\nworkingset_refault_file 3\n")
	if file != 500 || refaults != 3*uint64(os.Getpagesize()) {
		t.Fatal(fmt.Sprint(file, refaults))
	}
}
