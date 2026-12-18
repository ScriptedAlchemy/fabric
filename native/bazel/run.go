package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	repb "github.com/bazelbuild/remote-apis/build/bazel/remote/execution/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var runJobID = regexp.MustCompile(`^fabric: job ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) · guest · `)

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

	report, err := os.OpenFile(filepath.Join(scratch, "report"), os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, status.Errorf(codes.Internal, "create Fabric report: %v", err)
	}
	defer report.Close()
	args := append([]string{"run", "--preset", "fleet", "--project", execRoot, "--no-profile", "--report-fd", "3", "--cwd", path.Join("/workspace", workingDir)}, s.args...)
	for _, entry := range c.GetEnvironmentVariables() {
		args = append(args, "--env="+entry.Name+"="+entry.Value)
	}
	args = append(append(args, "--"), c.GetArguments()...)
	cmd := exec.CommandContext(ctx, s.fabric, args...)
	// Fabric handles SIGTERM by cancelling the guest and withdrawing the export.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 30 * time.Second
	cmd.ExtraFiles = []*os.File{report}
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
	id, providerClipped, err := readRunReport(report, cmd.ProcessState.ExitCode())
	if err != nil {
		return nil, err
	}
	exitCode, err := s.inspectRun(ctx, id, cmd.ProcessState.ExitCode())
	if err != nil {
		return nil, err
	}
	if providerClipped {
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

func readRunReport(report *os.File, cliExit int) (string, bool, error) {
	if _, err := report.Seek(0, io.SeekStart); err != nil {
		return "", false, status.Errorf(codes.Internal, "read Fabric report: %v", err)
	}
	lines := bufio.NewScanner(report)
	lines.Buffer(make([]byte, 4096), 1<<20)
	var id string
	if lines.Scan() {
		if match := runJobID.FindStringSubmatch(lines.Text()); match != nil {
			id = match[1]
		}
	}
	clipped := false
	for lines.Scan() {
		clipped = clipped || lines.Text() == "fabric: The provider truncated the captured output."
	}
	if err := lines.Err(); err != nil {
		return "", false, status.Errorf(codes.Internal, "read Fabric report: %v", err)
	}
	if id == "" {
		return "", false, status.Errorf(codes.Internal, "Fabric did not identify a job (CLI exit %d)", cliExit)
	}
	return id, clipped, nil
}

func (s *server) inspectRun(ctx context.Context, id string, cliExit int) (int32, error) {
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
