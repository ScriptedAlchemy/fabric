package main

import "C"

import (
	"context"
	"fmt"
	"net"
	"os"
)

// FabricNetworkStart takes ownership of the connected datagram FD. Swift
// owns the returned kernel argument. This helper exits with its single VM.
//
//export FabricNetworkStart
func FabricNetworkStart(fd C.int) *C.char {
	file := os.NewFile(uintptr(fd), "guest network")
	wire, err := net.FileConn(file)
	file.Close()
	if err == nil {
		n := network{dial: (&net.Dialer{}).DialContext, lookup: systemLookup}
		err = n.start(context.Background(), wire)
		if err == nil {
			return C.CString(kernelIP)
		}
		wire.Close()
	}
	fmt.Fprintln(os.Stderr, "guest network:", err)
	return nil
}

func main() {}
