//go:build linux && !span_shim

package main

// Direct go test builds do not need the generated static shim. The release
// build-span script compiles shim/stub.bin and shim/start.bin and builds with
// the span_shim tag so the member embeds those exact artifacts.
var shimStubBytes []byte
var shimStartBytes []byte
