package main

import "C"

import (
	"context"
	"fmt"
	"net"
	"os"
)

// FabricNetworkStart takes ownership of the connected datagram FD and of the
// stream FD to Fabric's connection gate. Swift owns the returned kernel
// argument. This helper exits with its single VM.
//
//export FabricNetworkStart
func FabricNetworkStart(fd, gateFD C.int) *C.char {
	file := os.NewFile(uintptr(fd), "guest network")
	wire, err := net.FileConn(file)
	file.Close()
	if err == nil {
		n := network{dial: (&net.Dialer{}).DialContext, lookup: systemLookup,
			admit: newGate(os.NewFile(uintptr(gateFD), "connection gate")).admit}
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
