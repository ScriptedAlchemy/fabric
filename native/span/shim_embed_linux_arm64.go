//go:build span_shim

package main

import _ "embed"

// shimStubBytes is the static origin stub served by the /.s FUSE file.
//
//go:embed shim/stub-arm64.bin
var shimStubBytes []byte

// shimStartBytes is the static credential and rlimit trampoline.
//
//go:embed shim/start-arm64.bin
var shimStartBytes []byte
