package main

import (
	"encoding/json"
	"testing"
)

func TestWorkspaceOverlayAcceptsOnlyTrueOverOneLiveReadOnlyWorkspace(t *testing.T) {
	decode := func(t *testing.T, text string) job {
		t.Helper()
		var work job
		if err := json.Unmarshal([]byte(text), &work); err != nil {
			t.Fatal(err)
		}
		return work
	}
	const lower = `"mounts":[{"tag":"fabric.export0","type":"export","path":"/workspace","readOnly":true,"msize":1048576}]`
	if enabled, err := checkWorkspaceOverlay(decode(t, `{`+lower+`}`)); enabled || err != nil {
		t.Fatalf("absent: %v %v", enabled, err)
	}
	if enabled, err := checkWorkspaceOverlay(decode(t, `{"workspaceOverlay":true,`+lower+`}`)); !enabled || err != nil {
		t.Fatalf("true: %v %v", enabled, err)
	}
	for _, refused := range []string{
		`{"workspaceOverlay":false,` + lower + `}`,
		`{"workspaceOverlay":null,` + lower + `}`,
		`{"workspaceOverlay":1,` + lower + `}`,
		`{"workspaceOverlay":"true",` + lower + `}`,
		`{"workspaceOverlay":{},` + lower + `}`,
		`{"workspaceOverlay":true}`,
		`{"workspaceOverlay":true,"workspaceChanges":[],` + lower + `}`,
		`{"workspaceOverlay":true,"workspaceEdits":[],` + lower + `}`,
		`{"workspaceOverlay":true,"mounts":[{"type":"export","path":"/workspace","readOnly":false}]}`,
		`{"workspaceOverlay":true,"mounts":[{"type":"export","path":"/workspace","readOnly":true,"immutable":true}]}`,
		`{"workspaceOverlay":true,"mounts":[{"type":"export","path":"/src","readOnly":true}]}`,
		`{"workspaceOverlay":true,"mounts":[{"type":"export","path":"/workspace","readOnly":true},{"type":"export","path":"/out","readOnly":false}]}`,
	} {
		if enabled, err := checkWorkspaceOverlay(decode(t, refused)); enabled || err == nil {
			t.Errorf("%s: accepted", refused)
		}
	}
}
