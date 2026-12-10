//go:build !linux

package main

import (
	"fmt"
	"os"
)

func main() {
	fmt.Fprintln(os.Stderr, "fabric-span runs inside a Linux guest")
	os.Exit(2)
}
