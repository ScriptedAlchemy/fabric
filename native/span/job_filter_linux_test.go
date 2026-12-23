package main

import (
	"encoding/binary"
	"testing"
)

// runFilter interprets the few instructions the filters use.
func runFilter(t *testing.T, filter []sockFilter, arch, nr, command uint32) uint32 {
	data := make([]byte, 64)
	binary.LittleEndian.PutUint32(data[0:], nr)
	binary.LittleEndian.PutUint32(data[4:], arch)
	binary.LittleEndian.PutUint32(data[24:], command)
	var value uint32
	for at := 0; at < len(filter); at++ {
		switch step := filter[at]; step.Code {
		case 0x20:
			value = binary.LittleEndian.Uint32(data[step.K:])
		case 0x15:
			if value == step.K {
				at += int(step.Jt)
			} else {
				at += int(step.Jf)
			}
		case 0x06:
			return step.K
		default:
			t.Fatalf("unknown instruction %x", step.Code)
		}
	}
	t.Fatal("the filter ended without an answer")
	return 0
}

func TestAJobCannotSetAFilesFlagsOrProjectThroughAnyEntry(t *testing.T) {
	const refused = 0x00050001
	for _, way := range entries {
		for _, number := range way.other {
			if got := runFilter(t, attributeFilter(), way.arch, number, 0); got != refused {
				t.Errorf("arch %x call %d gave %x", way.arch, number, got)
			}
		}
		for _, number := range way.ioctls {
			for _, command := range setAttributeIoctls {
				if got := runFilter(t, attributeFilter(), way.arch, number, command); got != refused {
					t.Errorf("arch %x ioctl %d command %x gave %x", way.arch, number, command, got)
				}
			}
			// Reading them, and every other ioctl, stays.
			for _, command := range []uint32{0x801c581f, 0x80086601, 0x5413} {
				if got := runFilter(t, attributeFilter(), way.arch, number, command); got != retAllow {
					t.Errorf("arch %x ioctl %d command %x gave %x", way.arch, number, command, got)
				}
			}
		}
		if got := runFilter(t, attributeFilter(), way.arch, 1, setAttributeIoctls[0]); got != retAllow {
			t.Errorf("arch %x: another call with that argument gave %x", way.arch, got)
		}
	}
}
