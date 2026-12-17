package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"unsafe"
)

type terminalSize struct {
	rows, columns, x, y uint16
}

const (
	terminalBytes byte = 1 + iota
	terminalResize
	terminalCheckStdout
	terminalCheckStderr
	terminalCheckExit
	terminalForwardOpen
	terminalForwardData
	terminalForwardFIN
	terminalForwardReset
	terminalForwardCredit
	terminalForwardPorts
	terminalForwardOpenAuto
	terminalFrameLimit = 64 << 10
)

func setTerminalSize(terminal *os.File, rows, columns uint16) error {
	if rows == 0 || columns == 0 {
		return errors.New("terminal rows and columns must be positive")
	}
	size := terminalSize{rows: rows, columns: columns}
	if err := ioctlPtr(int(terminal.Fd()), syscall.TIOCSWINSZ, unsafe.Pointer(&size)); err != 0 {
		return err
	}
	return nil
}

func openTerminal(rows, columns uint16) (*os.File, *os.File, error) {
	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		return nil, nil, err
	}
	var unlock, number uint32
	var slave *os.File
	if errno := ioctlPtr(int(master.Fd()), syscall.TIOCSPTLCK, unsafe.Pointer(&unlock)); errno != 0 {
		err = fmt.Errorf("unlock guest PTY: %w", errno)
	} else if errno := ioctlPtr(int(master.Fd()), syscall.TIOCGPTN, unsafe.Pointer(&number)); errno != 0 {
		err = fmt.Errorf("identify guest PTY: %w", errno)
	} else if err = setTerminalSize(master, rows, columns); err == nil {
		slave, err = os.OpenFile(fmt.Sprintf("/dev/pts/%d", number), os.O_RDWR|syscall.O_NOCTTY, 0)
	}
	if err != nil {
		master.Close()
		return nil, nil, err
	}
	return master, slave, nil
}

func terminalInput(input io.Reader, master *os.File, dev *devTerminal, forwards *terminalForwards) error {
	var header [5]byte
	var data [terminalFrameLimit]byte
	for {
		if _, err := io.ReadFull(input, header[:]); err != nil {
			return err
		}
		switch header[0] {
		case terminalBytes:
			n := binary.BigEndian.Uint32(header[1:])
			if n == 0 || n > uint32(len(data)) {
				return fmt.Errorf("invalid terminal input size %d", n)
			}
			if _, err := io.ReadFull(input, data[:n]); err == io.EOF {
				return io.ErrUnexpectedEOF
			} else if err != nil {
				return err
			}
			if _, err := master.Write(data[:n]); err != nil {
				return err
			}
		case terminalResize:
			if err := setTerminalSize(master, binary.BigEndian.Uint16(header[1:3]), binary.BigEndian.Uint16(header[3:])); err != nil {
				return err
			}
		case terminalCheckStdout, terminalCheckStderr, terminalCheckExit:
			if dev == nil {
				return errors.New("invalid terminal input frame")
			}
			payload, err := readDevTerminalReply(input, header, data[:])
			if err != nil {
				return err
			}
			dev.reply(header, payload)
		case terminalForwardOpen, terminalForwardData, terminalForwardFIN, terminalForwardReset, terminalForwardCredit, terminalForwardOpenAuto:
			n := binary.BigEndian.Uint32(header[1:])
			if n < 4 || n > 4+terminalForwardChunk {
				return fmt.Errorf("invalid terminal forward size %d", n)
			}
			if _, err := io.ReadFull(input, data[:n]); err == io.EOF {
				return io.ErrUnexpectedEOF
			} else if err != nil {
				return err
			}
			if err := forwards.frame(header[0], data[:n]); err != nil {
				return err
			}
		default:
			return errors.New("invalid terminal input frame")
		}
	}
}

func terminalOutput(output io.Writer, master, exited *os.File) error {
	type pollFD struct {
		fd            int32
		events, ready int16
	}
	poll := [2]pollFD{{int32(master.Fd()), pollInFlag, 0}, {int32(exited.Fd()), pollInFlag, 0}}
	buf := make([]byte, 32768)
	for {
		_, _, errno := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&poll)), 2, 0, 0, 0, 0)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return errno
		}
		if poll[0].ready&pollInFlag == 0 {
			return nil
		}
		n, err := master.Read(buf)
		if n > 0 {
			if _, err := output.Write(buf[:n]); err != nil {
				return err
			}
		}
		if err != nil {
			if errors.Is(err, syscall.EIO) || err == io.EOF {
				return nil
			}
			return err
		}
	}
}

func terminal(args []string, input io.Reader, output io.Writer, records *terminalRecords, dev *devTerminal) (int, error) {
	auto := len(args) > 0 && args[0] == "--forward-auto"
	if auto {
		args = args[1:]
	}
	if len(args) < 4 {
		return 2, errors.New("terminal requires rows, columns, TERM and a command")
	}
	rows, err := strconv.ParseUint(args[0], 10, 16)
	if err != nil {
		return 2, err
	}
	cols, err := strconv.ParseUint(args[1], 10, 16)
	if err != nil {
		return 2, err
	}
	master, slave, err := openTerminal(uint16(rows), uint16(cols))
	if err != nil {
		return 1, fmt.Errorf("open guest terminal: %w", err)
	}
	defer master.Close()
	defer slave.Close()
	done, complete, err := os.Pipe()
	if err != nil {
		return 1, err
	}
	defer done.Close()
	defer complete.Close()
	cmd := exec.Command(args[3], args[4:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.Env = append(os.Environ(), "TERM="+args[2])
	if dev != nil {
		cmd.Env = append(cmd.Env, dev.environment()...)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0, Pdeathsig: syscall.SIGKILL}
	if err := cmd.Start(); err != nil {
		return 1, err
	}
	slave.Close()
	// Only host input controls forwards, so they end with it or with the command.
	forwards := newTerminalForwards(records)
	defer forwards.close()
	stopDiscovery := func() {}
	if auto {
		forwards.session = cmd.Process.Pid
		stopDiscovery = forwards.discover()
	}
	inputFailed := make(chan error, 1)
	go func() {
		err := terminalInput(input, master, dev, forwards)
		forwards.close()
		if err == io.EOF {
			cmd.Process.Signal(syscall.SIGHUP)
		} else if !errors.Is(err, os.ErrClosed) && !errors.Is(err, syscall.EIO) {
			inputFailed <- err
			cmd.Process.Kill()
		}
	}()
	status := make(chan error, 1)
	go func() {
		status <- cmd.Wait()
		complete.Close()
	}()
	outputErr := terminalOutput(output, master, done)
	if outputErr != nil {
		cmd.Process.Kill()
	}
	err = <-status
	stopDiscovery()
	if outputErr != nil {
		return 1, outputErr
	}
	select {
	case inputErr := <-inputFailed:
		return 1, fmt.Errorf("read terminal input: %w", inputErr)
	default:
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		status := exit.Sys().(syscall.WaitStatus)
		if status.Signaled() {
			return 128 + int(status.Signal()), nil
		}
		return exit.ExitCode(), nil
	}
	if err != nil {
		return 1, err
	}
	return 0, nil
}

func runTerminal(args []string, offersCheck bool) int {
	records := &terminalRecords{out: os.Stderr}
	var dev *devTerminal
	if offersCheck {
		var err error
		dev, err = openDevTerminal(records)
		if err != nil {
			fmt.Fprintln(records, "fabric terminal:", err)
			return 1
		}
		defer dev.close()
	}
	code, err := terminal(args, os.Stdin, os.Stdout, records, dev)
	if err != nil {
		fmt.Fprintln(records, "fabric terminal:", err)
	}
	return code
}
