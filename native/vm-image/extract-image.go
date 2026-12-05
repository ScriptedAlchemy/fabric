// extract-image unwraps the raw arm64 Image from Alpine's EFI zboot executable.
package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"os"
)

func main() {
	if len(os.Args) != 3 {
		panic("usage: extract-image VMLINUZ IMAGE")
	}
	wrapped, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}
	offset := bytes.Index(wrapped, []byte{0x1f, 0x8b, 0x08})
	if offset < 0 {
		panic("EFI zboot executable has no gzip payload")
	}
	reader, err := gzip.NewReader(bytes.NewReader(wrapped[offset:]))
	if err != nil {
		panic(err)
	}
	reader.Multistream(false)
	image, err := io.ReadAll(reader)
	if err != nil {
		panic(err)
	}
	if len(image) < 60 || !bytes.Equal(image[56:60], []byte("ARMd")) {
		panic("payload is not a raw arm64 Image")
	}
	if err := os.WriteFile(os.Args[2], image, 0644); err != nil {
		panic(err)
	}
}
