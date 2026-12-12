//go:build linux && span_shim

package main

import _ "embed"

// shimStubBytes is the static origin stub served by the /.s FUSE file.
//
//go:embed shim/stub.bin
var shimStubBytes []byte

// shimStartBytes is the static credential and rlimit trampoline used on ARM64.
//
//go:embed shim/start.bin
var shimStartBytes []byte
