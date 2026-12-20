package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var runJobID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

const recordLineLimit = 4096

type fabricRecord struct {
	Type     *string `json:"type"`
	ID       *string `json:"id"`
	State    *string `json:"state"`
	Provider *string `json:"provider"`
	Backend  *string `json:"backend"`
	Clipped  *struct {
		Stdout *bool `json:"stdout"`
		Stderr *bool `json:"stderr"`
	} `json:"clipped"`
	ExitCode *int32 `json:"exitCode"`
}

type settledRun struct {
	id       string
	state    string
	exitCode *int32
	clipped  bool
}

type fabricRunJob struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Finished *int64 `json:"finished"`
	ExitCode *int32 `json:"exitCode"`
	Problem  string `json:"problem"`
}

func (s *server) run(ctx context.Context, a *repb.Action, c *repb.Command) (out *repb.ActionResult, retErr error) {
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}
	workingDir := c.GetWorkingDirectory()
	if workingDir != "" && !validOutputPath(workingDir) {
		return nil, status.Errorf(codes.InvalidArgument, "invalid working directory %q", workingDir)
	}
	if len(c.GetOutputNodeProperties()) != 0 {
		return nil, status.Error(codes.InvalidArgument, "output node properties are unsupported")
	}
	outputs, err := declaredOutputs(c)
	if err != nil {
		return nil, err
	}
	if err := checkRunCommand(c); err != nil {
		return nil, err
	}

	scratch, err := os.MkdirTemp(s.root, "run-")
	if err != nil {
		return nil, status.Errorf(codes.Internal, "create action scratch: %v", err)
	}
	defer func() {
		if err := os.RemoveAll(scratch); err != nil && retErr == nil {
			out, retErr = nil, status.Errorf(codes.Internal, "remove action scratch: %v", err)
		}
	}()
	execRoot := filepath.Join(scratch, "project")
	if err := os.Mkdir(execRoot, 0o700); err != nil {
		return nil, status.Errorf(codes.Internal, "create action project: %v", err)
	}
	if err := s.materialize(execRoot, a.GetInputRootDigest()); err != nil {
		return nil, err
	}
	if err := prepareRunOutputs(execRoot, workingDir, outputs); err != nil {
		return nil, err
	}

	report, err := os.OpenFile(filepath.Join(scratch, "report"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "create Fabric report: %v", err)
	}
	defer report.Close()
	record, err := os.OpenFile(filepath.Join(scratch, "record"), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "create Fabric record: %v", err)
	}
	defer record.Close()
	args := append([]string{"run", "--preset", "fleet", "--project", execRoot, "--no-profile", "--live", "--report-fd", "3", "--record-fd", "4", "--cwd", path.Join("/workspace", workingDir)}, s.args...)
	for _, entry := range c.GetEnvironmentVariables() {
		args = append(args, "--env="+entry.Name+"="+entry.Value)
	}
	args = append(append(args, "--"), c.GetArguments()...)
	cmd := exec.CommandContext(ctx, s.fabric, args...)
	// Fabric handles SIGTERM by cancelling the guest and withdrawing the export.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 30 * time.Second
	cmd.ExtraFiles = []*os.File{report, record}
	stdout := runOutput{limit: maxByteStreamBlob}
	stderr := runOutput{limit: maxByteStreamBlob}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	runErr := cmd.Run()
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}
	var exitErr *exec.ExitError
	if runErr != nil && (!errors.As(runErr, &exitErr) || exitErr.ExitCode() < 0) {
		return nil, status.Errorf(codes.Internal, "Fabric run: %v", runErr)
	}
	settled, err := readRunRecord(record, cmd.ProcessState.ExitCode())
	if err != nil {
		return nil, err
	}
	exitCode, err := s.inspectRun(ctx, settled, cmd.ProcessState.ExitCode())
	if err != nil {
		return nil, err
	}
	if settled.clipped {
		return nil, status.Error(codes.ResourceExhausted, "Fabric reported truncated guest output")
	}
	if stdout.clipped || stderr.clipped {
		return nil, status.Errorf(codes.ResourceExhausted, "guest stdout or stderr exceeds %d bytes", maxByteStreamBlob)
	}
	result, err := s.collect(execRoot, c)
	if err != nil {
		return nil, err
	}
	result.ExitCode = exitCode
	if stdout.data.Len() != 0 {
		result.StdoutDigest, err = s.put(stdout.data.Bytes())
		if err != nil {
			return nil, err
		}
	}
	if stderr.data.Len() != 0 {
		result.StderrDigest, err = s.put(stderr.data.Bytes())
		if err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, status.FromContextError(err).Err()
	}
	return result, nil
}

func checkRunCommand(c *repb.Command) error {
	if len(c.Arguments) == 0 || c.Arguments[0] == "" {
		return status.Error(codes.InvalidArgument, "action has no executable")
	}
	for _, arg := range c.Arguments {
		if strings.ContainsRune(arg, 0) {
			return status.Error(codes.InvalidArgument, "command argument contains NUL")
		}
	}
	names := make(map[string]bool, len(c.EnvironmentVariables))
	for _, entry := range c.EnvironmentVariables {
		name := entry.GetName()
		if name == "" || strings.ContainsAny(name, "=\x00") || strings.ContainsRune(entry.GetValue(), 0) {
			return status.Error(codes.InvalidArgument, "invalid command environment variable")
		}
		if names[name] {
			return status.Errorf(codes.InvalidArgument, "repeated command environment variable %q", name)
		}
		names[name] = true
	}
	return nil
}

func prepareRunOutputs(root, workingDir string, outputs []declaredOutput) error {
	r, err := os.OpenRoot(root)
	if err != nil {
		return status.Errorf(codes.Internal, "open action project: %v", err)
	}
	defer r.Close()
	work, err := r.OpenRoot(path.Join(".", workingDir))
	if err != nil {
		return outputAccessError("working directory", workingDir, err)
	}
	defer work.Close()
	for _, output := range outputs {
		if err := work.MkdirAll(path.Dir(output.path), 0o755); err != nil {
			return outputAccessError("output parent", output.path, err)
		}
	}
	return nil
}

func readRunRecord(record *os.File, cliExit int) (settledRun, error) {
	if _, err := record.Seek(0, io.SeekStart); err != nil {
		return settledRun{}, status.Errorf(codes.Internal, "read Fabric record: %v", err)
	}
	data, err := io.ReadAll(io.LimitReader(record, 2*recordLineLimit+1))
	if err != nil {
		return settledRun{}, status.Errorf(codes.Internal, "read Fabric record: %v", err)
	}
	invalid := func(format string, args ...any) (settledRun, error) {
		return settledRun{}, status.Errorf(codes.Internal, "Fabric wrote an invalid job record (CLI exit %d): %s", cliExit, fmt.Sprintf(format, args...))
	}
	var lines [][]byte
	for len(data) > 0 {
		end := bytes.IndexByte(data, '\n')
		if end < 0 {
			return invalid("unterminated line")
		}
		if end+1 > recordLineLimit {
			return invalid("line exceeds %d bytes", recordLineLimit)
		}
		lines, data = append(lines, data[:end]), data[end+1:]
	}
	if len(lines) == 0 {
		return settledRun{}, status.Errorf(codes.Internal, "Fabric did not identify a job (CLI exit %d)", cliExit)
	}
	registered, err := decodeRecord(lines[0])
	if err != nil {
		return invalid("%v", err)
	}
	if *registered.Type != "registered" || registered.State != nil || registered.Clipped != nil || registered.ExitCode != nil || registered.Provider != nil || registered.Backend != nil {
		return invalid("the first record is not a registration")
	}
	id := *registered.ID
	if len(lines) == 1 {
		return settledRun{}, status.Errorf(codes.Internal, "Fabric did not settle job %s (CLI exit %d)", id, cliExit)
	}
	if len(lines) > 2 {
		return invalid("more than two records")
	}
	settled, err := decodeRecord(lines[1])
	if err != nil {
		return invalid("%v", err)
	}
	if *settled.Type != "settled" || *settled.ID != id {
		return invalid("the second record does not settle job %s", id)
	}
	if settled.State == nil || settled.Clipped == nil || settled.Clipped.Stdout == nil || settled.Clipped.Stderr == nil {
		return invalid("the settlement lacks state or clipped")
	}
	state := *settled.State
	switch state {
	case "succeeded", "failed":
	case "refused", "cancelled", "unknown", "lost", "killed", "queued", "detached":
		if settled.ExitCode != nil {
			return invalid("a %s job has an exit code", state)
		}
	default:
		return invalid("unknown state %q", state)
	}
	if settled.ExitCode != nil && (*settled.ExitCode < 0 || *settled.ExitCode > 255) {
		return invalid("exit code %d", *settled.ExitCode)
	}
	if state == "succeeded" && (settled.ExitCode == nil || *settled.ExitCode != 0) {
		return invalid("a succeeded job lacks exit 0")
	}
	for _, name := range []*string{settled.Provider, settled.Backend} {
		if name != nil && *name == "" {
			return invalid("empty provider or backend")
		}
	}
	return settledRun{id: id, state: state, exitCode: settled.ExitCode, clipped: *settled.Clipped.Stdout || *settled.Clipped.Stderr}, nil
}

func decodeRecord(line []byte) (fabricRecord, error) {
	var record fabricRecord
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&record); err != nil {
		return record, err
	}
	if !utf8.Valid(line) || !json.Valid(line) {
		return record, errors.New("invalid JSON or UTF-8")
	}
	if record.Type == nil || record.ID == nil || !runJobID.MatchString(*record.ID) {
		return record, errors.New("missing type or job ID")
	}
	return record, nil
}

func (s *server) inspectRun(ctx context.Context, settled settledRun, cliExit int) (int32, error) {
	id := settled.id
	cmd := exec.CommandContext(ctx, s.fabric, "inspect", id, "--json")
	cmd.WaitDelay = 5 * time.Second
	output := runOutput{limit: 1 << 20}
	cmd.Stdout = &output
	err := cmd.Run()
	if ctx.Err() != nil {
		return 0, status.FromContextError(ctx.Err()).Err()
	}
	if err != nil || output.clipped {
		return 0, status.Errorf(codes.Internal, "could not inspect Fabric job %s", id)
	}
	var job fabricRunJob
	if err := json.Unmarshal(output.data.Bytes(), &job); err != nil || job.ID != id || job.Finished == nil {
		return 0, status.Errorf(codes.Internal, "could not confirm Fabric job %s finished", id)
	}
	if job.State != settled.state || (job.ExitCode == nil) != (settled.exitCode == nil) || job.ExitCode != nil && *job.ExitCode != *settled.exitCode {
		return 0, status.Errorf(codes.Internal, "Fabric job %s history disagrees with its settlement", id)
	}
	switch job.State {
	case "succeeded", "failed":
		if job.ExitCode == nil || *job.ExitCode < 0 || *job.ExitCode > 255 || int(*job.ExitCode) != cliExit || (job.State == "succeeded") != (cliExit == 0) || job.Problem != "" {
			return 0, status.Errorf(codes.Internal, "could not confirm Fabric job %s exit or cleanup: %s", id, job.Problem)
		}
		return *job.ExitCode, nil
	case "queued":
		return 0, status.Errorf(codes.Unavailable, "Fabric job %s was not admitted: %s", id, job.Problem)
	case "refused":
		return 0, status.Errorf(codes.FailedPrecondition, "Fabric job %s was refused: %s", id, job.Problem)
	case "cancelled":
		return 0, status.Errorf(codes.Canceled, "Fabric job %s was cancelled: %s", id, job.Problem)
	default:
		return 0, status.Errorf(codes.Internal, "Fabric job %s ended %s without a confirmed exit: %s", id, job.State, job.Problem)
	}
}

type runOutput struct {
	data    bytes.Buffer
	limit   int
	clipped bool
}

func (w *runOutput) Write(p []byte) (int, error) {
	n := min(len(p), w.limit-w.data.Len())
	w.clipped = w.clipped || n < len(p)
	w.data.Write(p[:n])
	return len(p), nil
}
