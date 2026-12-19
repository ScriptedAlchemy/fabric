package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
	"github.com/google/uuid"
)

type config struct {
	node, cli, repo, org, group, label, image, platform, workflow string
	deadline, timeout                                             time.Duration
	providers                                                     []string
	cpus, memory, maxRunners                                      int
	span, probe, tokenStdin, ownerCI                              bool
	readinessVariable                                             string
}

func parse(args []string) (config, error) {
	var c config
	if len(args) < 3 || (args[2] != "start" && args[2] != "probe") {
		return c, errors.New("use fabric actions start or fabric actions probe")
	}
	c.node, c.cli, c.probe = args[0], args[1], args[2] == "probe"
	f := flag.NewFlagSet("fabric actions "+args[2], flag.ContinueOnError)
	f.StringVar(&c.image, "image", "", "trusted Docker image with start-runner")
	f.StringVar(&c.platform, "platform", "linux/arm64", "linux/arm64 or linux/amd64")
	f.DurationVar(&c.deadline, "deadline", 30*time.Minute, "wait for capacity and startup")
	f.DurationVar(&c.timeout, "timeout", 0, "guest runtime, defaults to the provider limit")
	f.IntVar(&c.cpus, "cpus", 4, "CPUs per guest")
	f.IntVar(&c.memory, "memory-mib", 8192, "MiB per guest")
	f.BoolVar(&c.span, "span", false, "use the first provider as origin and the second as peer")
	f.Func("provider", "enrolled provider name or ID", func(name string) error {
		if strings.TrimSpace(name) == "" || strings.HasPrefix(name, "-") {
			return errors.New("expected a provider name or ID")
		}
		c.providers = append(c.providers, name)
		return nil
	})
	if !c.probe {
		f.BoolVar(&c.ownerCI, "owner-ci", false, "verify owner CI runs with gh (requires --repo and --workflow)")
		f.StringVar(&c.readinessVariable, "readiness-variable", "", "update a pre-created GitHub repository readiness variable")
		f.BoolVar(&c.tokenStdin, "token-stdin", false, "read a GitHub access token from stdin instead of using a GitHub App")
		f.StringVar(&c.repo, "repo", "", "GitHub repository OWNER/REPO (defaults to manual dispatches from main)")
		f.StringVar(&c.workflow, "workflow", "", "repository workflow filename (default fabric-actions.yml)")
		f.StringVar(&c.org, "org", "", "GitHub organization with a restricted runner group")
		f.StringVar(&c.group, "group", "", "organization runner group")
		f.StringVar(&c.label, "label", "", "unique scale set name starting with fabric-")
		f.IntVar(&c.maxRunners, "max-runners", 1, "maximum concurrent runners")
	}
	if err := f.Parse(args[3:]); err != nil {
		return c, err
	}
	if f.NArg() != 0 || c.image == "" || strings.ContainsAny(c.image, " \t\r\n") || strings.HasPrefix(c.image, "-") || c.cpus < 1 || c.memory < 128 ||
		(c.platform != "linux/arm64" && c.platform != "linux/amd64") {
		return c, errors.New("expected --image REF, a supported Linux platform and a positive guest size. See fabric help actions")
	}
	if c.deadline <= 0 || c.timeout < 0 || c.deadline%time.Millisecond != 0 || c.timeout%time.Millisecond != 0 ||
		c.deadline.Milliseconds() > 2147483647 || c.timeout.Milliseconds() > 2147483647 {
		return c, errors.New("expected a positive --deadline and a nonnegative --timeout in whole milliseconds, up to 2147483647ms")
	}
	if c.span {
		if c.platform != "linux/arm64" || len(c.providers) != 2 || c.providers[0] == c.providers[1] {
			return c, errors.New("--span needs linux/arm64 and two distinct --provider selections")
		}
	} else if len(c.providers) > 1 {
		return c, errors.New("multiple providers require --span")
	}
	if c.probe {
		return c, nil
	}
	if !regexp.MustCompile(`^fabric-[a-zA-Z0-9_-]+$`).MatchString(c.label) || c.maxRunners < 1 || c.maxRunners > 64 {
		return c, errors.New("use --label fabric-NAME and --max-runners between 1 and 64")
	}
	if c.ownerCI && (c.repo == "" || c.workflow == "" || c.span) {
		return c, errors.New("--owner-ci requires --repo, an explicit --workflow and a single guest")
	}
	if c.readinessVariable != "" {
		if err := validateReadinessName(c.readinessVariable); err != nil {
			return c, err
		}
		if !c.ownerCI || len(c.providers) != 1 {
			return c, errors.New("--readiness-variable requires --owner-ci and exactly one pinned --provider")
		}
	}
	if c.repo != "" {
		if c.workflow == "" {
			c.workflow = "fabric-actions.yml"
		}
		if !regexp.MustCompile(`^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*[.]ya?ml$`).MatchString(c.workflow) {
			return c, errors.New("--workflow needs a filename in .github/workflows")
		}
		if c.org != "" || c.group != "" || !regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9_.-]*$`).MatchString(c.repo) || strings.HasPrefix(strings.ToLower(c.repo), "enterprises/") {
			return c, errors.New("use --repo OWNER/REPO alone or --org NAME --group GROUP")
		}
	} else if c.workflow != "" || !regexp.MustCompile(`^[A-Za-z0-9-]+$`).MatchString(c.org) || strings.TrimSpace(c.group) == "" || strings.EqualFold(c.group, "default") {
		return c, errors.New("use --repo OWNER/REPO with an optional --workflow FILE or --org NAME with a restricted --group")
	}
	return c, nil
}

func client(c config, input io.Reader) (*scaleset.Client, error) {
	url := "https://github.com/" + c.repo + c.org
	info := scaleset.SystemInfo{System: "fabric", Subsystem: "listener", Version: "0.1.0", CommitSHA: "NA"}
	if c.tokenStdin {
		const limit = 8192
		data, err := io.ReadAll(io.LimitReader(input, limit+1))
		token := strings.TrimSuffix(strings.TrimSuffix(string(data), "\n"), "\r")
		if err != nil || len(data) > limit || token == "" || strings.ContainsAny(token, " \t\r\n\x00") {
			return nil, errors.New("expected one GitHub access token on stdin")
		}
		return scaleset.NewClientWithPersonalAccessToken(scaleset.NewClientWithPersonalAccessTokenConfig{
			GitHubConfigURL: url, SystemInfo: info, PersonalAccessToken: token,
		})
	}
	id, err := strconv.ParseInt(os.Getenv("FABRIC_ACTIONS_INSTALLATION_ID"), 10, 64)
	app := os.Getenv("FABRIC_ACTIONS_CLIENT_ID")
	if err != nil || id <= 0 || app == "" {
		return nil, errors.New("set FABRIC_ACTIONS_CLIENT_ID, FABRIC_ACTIONS_INSTALLATION_ID and FABRIC_ACTIONS_KEY_FILE for the GitHub App")
	}
	key, err := os.ReadFile(os.Getenv("FABRIC_ACTIONS_KEY_FILE"))
	if err != nil {
		return nil, fmt.Errorf("read FABRIC_ACTIONS_KEY_FILE: %w", err)
	}
	return scaleset.NewClientWithGitHubApp(scaleset.ClientWithGitHubAppConfig{
		GitHubConfigURL: url, SystemInfo: info,
		GitHubAppAuth: scaleset.GitHubAppAuth{ClientID: app, InstallationID: id, PrivateKey: string(key)},
	})
}

func serve(ctx context.Context, c config) (result error) {
	api, err := client(c, os.Stdin)
	if err != nil {
		return err
	}
	groupID := 1
	if c.org != "" {
		group, err := api.GetRunnerGroupByName(ctx, c.group)
		if err != nil {
			return errors.New("cannot find runner group, check the group name and GitHub App permissions")
		}
		if group.IsDefault || group.ID <= 1 {
			return errors.New("refusing the default organization runner group")
		}
		groupID = group.ID
	}
	set, err := api.CreateRunnerScaleSet(ctx, &scaleset.RunnerScaleSet{
		Name: c.label, RunnerGroupID: groupID, RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
	})
	if err != nil {
		return fmt.Errorf("cannot create scale set %s, check the GitHub App permissions and choose a unique label", c.label)
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := api.DeleteRunnerScaleSet(cleanup, set.ID); err != nil {
			result = errors.Join(result, fmt.Errorf("could not remove scale set %d", set.ID))
		}
	}()
	session, err := api.MessageSessionClient(ctx, set.ID, "fabric-"+uuid.NewString())
	if err != nil {
		return errors.New("could not open the GitHub message session")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if session.Close(cleanup) != nil {
			result = errors.Join(result, errors.New("could not close the GitHub message session"))
		}
	}()
	l, err := listener.New(session, listener.Config{ScaleSetID: set.ID, MaxRunners: c.maxRunners})
	if err != nil {
		return err
	}
	var readiness *readinessReporter
	if c.readinessVariable != "" {
		readiness = newReadinessReporter(c)
	}
	pool := &pool{
		max: c.maxRunners, active: make(map[string]*runner),
		repo: c.repo, workflow: c.workflow, acquired: make(map[int64]bool),
		acquire: session.AcquireJobs, run: c.run, remove: api.RemoveRunner,
		readiness: readiness,
		jit: func(ctx context.Context, name string) (*scaleset.RunnerScaleSetJitRunnerConfig, error) {
			return api.GenerateJitRunnerConfig(ctx, &scaleset.RunnerScaleSetJitRunnerSetting{
				Name: name, WorkFolder: "/tmp/fabric-actions-work",
			}, set.ID)
		},
	}
	if c.ownerCI {
		pool.github = readGitHub
	}
	defer pool.stop()
	fmt.Fprintf(os.Stderr, "Listening for %s jobs on GitHub scale set %d (limit %d)\n", c.label, set.ID, c.maxRunners)
	runErr := l.Run(ctx, pool)
	if readiness != nil {
		if clearErr := readiness.stop(context.Background()); clearErr != nil {
			fmt.Fprintln(os.Stderr, clearErr)
		}
	}
	if ctx.Err() != nil && errors.Is(runErr, context.Canceled) {
		return nil
	}
	if runErr != nil {
		return fmt.Errorf("GitHub listener stopped for scale set %d", set.ID)
	}
	return nil
}

func main() {
	c, err := parse(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	if c.probe {
		err = c.run(ctx, "")
	} else {
		err = serve(ctx, c)
	}
	cancel()
	if err != nil {
		fmt.Fprintln(os.Stderr, "fabric actions:", err)
		os.Exit(1)
	}
}
