package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/actions/scaleset"
	"github.com/actions/scaleset/listener"
)

const runnerGroup = 1

func githubClient(ctx context.Context, repo, subsystem string, setID int) (*scaleset.Client, error) {
	token, err := output(ctx, "gh", "auth", "token", "--hostname", "github.com")
	if err != nil || strings.TrimSpace(string(token)) == "" {
		return nil, errors.New("GitHub authentication unavailable")
	}
	client, err := scaleset.NewClientWithPersonalAccessToken(scaleset.NewClientWithPersonalAccessTokenConfig{
		GitHubConfigURL: "https://github.com/" + repo, PersonalAccessToken: strings.TrimSpace(string(token)),
		SystemInfo: scaleset.SystemInfo{System: "fabric-ci", Version: "1", Subsystem: subsystem, ScaleSetID: setID},
	}, scaleset.WithHTTPClient(&http.Client{Timeout: requestTimeout}))
	if err != nil {
		return nil, errors.New("cannot configure GitHub scale sets client")
	}
	return client, nil
}

func noRetry(ctx context.Context) context.Context {
	return scaleset.WithRequestRetry(ctx, func(retry *scaleset.RetryConfig) { retry.Max = 0 })
}

func verifySet(set *scaleset.RunnerScaleSet, p pool) error {
	if set == nil || set.ID <= 0 || (p.setID != 0 && set.ID != p.setID) || set.Name != p.label ||
		set.RunnerGroupID != runnerGroup || len(set.Labels) != 1 || set.Labels[0].Name != p.label ||
		!strings.EqualFold(set.Labels[0].Type, "system") || !set.RunnerSetting.DisableUpdate {
		return errors.New("scale set identity or settings differ from the expected pool")
	}
	return nil
}

type scaleSets interface {
	GetRunnerScaleSetByID(context.Context, int) (*scaleset.RunnerScaleSet, error)
}

func readSet(ctx context.Context, client scaleSets, p pool) (*scaleset.RunnerScaleSet, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	set, err := client.GetRunnerScaleSetByID(ctx, p.setID)
	if err != nil {
		return nil, errors.New("GitHub scale set lookup failed")
	}
	return set, verifySet(set, p)
}

type provisionSets interface {
	scaleSets
	GetRunnerScaleSet(context.Context, int, string) (*scaleset.RunnerScaleSet, error)
	CreateRunnerScaleSet(context.Context, *scaleset.RunnerScaleSet) (*scaleset.RunnerScaleSet, error)
}

func provisionPool(ctx context.Context, client provisionSets, p pool) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	if p.setID > 0 {
		_, err := readSet(ctx, client, p)
		return p.setID, err
	}
	set, err := client.GetRunnerScaleSet(ctx, runnerGroup, p.label)
	if err != nil {
		return 0, errors.New("GitHub scale set name lookup failed")
	}
	if set == nil {
		set, err = client.CreateRunnerScaleSet(noRetry(ctx), &scaleset.RunnerScaleSet{
			Name: p.label, RunnerGroupID: runnerGroup,
			Labels: []scaleset.Label{{Name: p.label, Type: "System"}}, RunnerSetting: scaleset.RunnerSetting{DisableUpdate: true},
		})
		if err != nil || set == nil || set.ID <= 0 {
			return 0, errors.New("create scale set could not be confirmed. Run provision again to check its name")
		}
		p.setID = set.ID
		set, err = readSet(ctx, client, p)
		if err != nil {
			return 0, err
		}
	}
	if err := verifySet(set, p); err != nil {
		return 0, err
	}
	return set.ID, nil
}

func provision(ctx context.Context, path string, c config) error {
	client, err := githubClient(ctx, c.Repository, "provision", 0)
	if err != nil {
		return err
	}
	ids := [2]int{}
	for index, p := range c.pools() {
		if ids[index], err = provisionPool(ctx, client, p); err != nil {
			return fmt.Errorf("%s: %w", p.label, err)
		}
	}
	c.ARM64.SetID, c.X64.SetID = &ids[0], &ids[1]
	if err := writePrivate(path, c); err != nil {
		return errors.New("save the verified scale set IDs")
	}
	fmt.Printf("%s=%d %s=%d\n", c.pools()[0].label, ids[0], c.pools()[1].label, ids[1])
	return nil
}

// The SDK detaches message acknowledgement from listener cancellation.
type boundedSession struct {
	*scaleset.MessageSessionClient
}

func (s boundedSession) GetMessage(ctx context.Context, cursor, capacity int) (*scaleset.RunnerScaleSetMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, scaleset.MessagePollTimeout+15*time.Second)
	defer cancel()
	return s.MessageSessionClient.GetMessage(ctx, cursor, capacity)
}

func (s boundedSession) DeleteMessage(ctx context.Context, id int) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	return s.MessageSessionClient.DeleteMessage(ctx, id)
}

var _ listener.Client = boundedSession{}
