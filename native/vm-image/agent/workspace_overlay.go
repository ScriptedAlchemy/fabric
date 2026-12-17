package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

// The overlay's directories live on the work disk, beside the root overlay's.
const workspaceOverlayDirectory = workMount + "/workspace"

// checkWorkspaceOverlay accepts only the literal true, on a job whose one mount is a live read-only /workspace.
func checkWorkspaceOverlay(work job) (bool, error) {
	if len(work.WorkspaceOverlay) == 0 {
		return false, nil
	}
	var enabled bool
	if err := json.Unmarshal(work.WorkspaceOverlay, &enabled); err != nil || !enabled || string(work.WorkspaceOverlay) != "true" {
		return false, errors.New("workspaceOverlay must be true")
	}
	if work.WorkspaceChanges != nil || work.WorkspaceEdits != nil {
		return false, errors.New("a workspace overlay excludes workspace changes and edits")
	}
	if len(work.Mounts) != 1 || work.Mounts[0].Path != workspaceDirectory || !work.Mounts[0].ReadOnly || work.Mounts[0].Immutable {
		return false, errors.New("a workspace overlay needs exactly one live read-only mount at /workspace")
	}
	return true, nil
}

// openWorkspaceOverlay makes the overlay's upper and work directories on the mounted work disk and keeps
// a descriptor to them, so the overlay can find them after the job's root hides the disk.
func openWorkspaceOverlay() (int, error) {
	if err := os.Mkdir(workspaceOverlayDirectory, 0700); err != nil {
		return -1, err
	}
	for _, name := range []string{"upper", "work"} {
		if err := os.Mkdir(workspaceOverlayDirectory+"/"+name, 0700); err != nil {
			return -1, err
		}
	}
	return unix.Open(workspaceOverlayDirectory, unix.O_PATH|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
}

// mountWorkspaceOverlay stacks an overlay on the read-only export at /workspace. The overlay's root is
// its upper directory, so that directory takes the owner and mode of the export's root.
func mountWorkspaceOverlay(directory int) error {
	var lower unix.Stat_t
	if err := unix.Stat(workspaceDirectory, &lower); err != nil {
		return err
	}
	at := "/proc/self/fd/" + strconv.Itoa(directory)
	upper := at + "/upper"
	if err := os.Chown(upper, int(lower.Uid), int(lower.Gid)); err != nil {
		return err
	}
	if err := unix.Chmod(upper, lower.Mode&07777); err != nil {
		return err
	}
	options := "lowerdir=" + workspaceDirectory + ",upperdir=" + upper + ",workdir=" + at + "/work"
	if err := unix.Mount("overlay", workspaceDirectory, "overlay", 0, options); err != nil {
		return fmt.Errorf("mount the workspace overlay: %w", err)
	}
	return nil
}
