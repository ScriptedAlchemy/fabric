//go:build linux && !span_shim

package main

// Direct go test builds do not need the generated static shim. The release
// build-span script compiles shim/stub-ARCH.bin and shim/start-ARCH.bin and
// builds with the span_shim tag so the member embeds those exact artifacts.
var shimStubBytes []byte
var shimStartBytes []byte
