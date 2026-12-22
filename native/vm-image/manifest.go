// manifest joins a kernel part and an initramfs into one image and writes its
// manifest.json. It refuses a kernel part that these sources did not produce.
// Without an output it only checks the part.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
)

const initramfs = "initramfs.cpio.gz"

type artifact struct {
	SHA256 string `json:"sha256"`
	Bytes  int    `json:"bytes"`
}

// provenance is what kernel.json and manifest.json both record.
type provenance struct {
	Architecture string              `json:"architecture"`
	PageSize     int                 `json:"pageSize"`
	Kernel       string              `json:"kernel"`
	Files        map[string]artifact `json:"files"`
	Inputs       []json.RawMessage   `json:"inputs"`
	Packages     map[string]string   `json:"packages"`
	Sources      map[string]string   `json:"sources"`
}

// kernelPart is kernel.json, which kernel.Dockerfile writes.
type kernelPart struct {
	Variant string `json:"variant"`
	provenance
}

type image struct {
	Format        int    `json:"format"`
	AgentProtocol int    `json:"agentProtocol"`
	Initramfs     string `json:"initramfs"`
	provenance
}

// The recorded agent sources skip what isNativeSetupInput in
// scripts/native-image-check.mjs skips, so a packaged installation can check them.
var notInput = regexp.MustCompile(`(?:^|/)(?:build|test|tests|testdata)(?:/|$)|_test\.go$|\.(?:a|bin|o|obj|node)$`)

var protocol = regexp.MustCompile(`(?m)^\s*protocol\s*=\s*([0-9]+)$`)

func measure(path string) (artifact, error) {
	data, err := os.ReadFile(path)
	sum := sha256.Sum256(data)
	return artifact{hex.EncodeToString(sum[:]), len(data)}, err
}

// checkKernelPart compares the part with the kernel sources beside the agent.
func checkKernelPart(part kernelPart, sources, directory, variant string) error {
	if part.Variant != variant {
		return fmt.Errorf("it is for %q, not %q", part.Variant, variant)
	}
	files := []string{"kernel.Dockerfile", "build-kernel.sh", "container-build.sh", "kernel.config", "kernel." + part.Architecture + ".config"}
	if variant == "arm64-64k" {
		files = append(files, "kernel.arm64-64k.config")
	}
	patches, err := filepath.Glob(filepath.Join(sources, "patches", "[^.]*.patch"))
	if err != nil {
		return err
	}
	for _, path := range patches {
		files = append(files, "patches/"+filepath.Base(path))
	}
	known := map[string]bool{"kernel.final.config": true} // Kconfig generates it inside the kernel build.
	for _, file := range files {
		known[file] = true
		current, err := measure(filepath.Join(sources, file))
		if err != nil {
			return err
		}
		if part.Sources[file] != current.SHA256 {
			return fmt.Errorf("it was built from another %s", file)
		}
	}
	for file := range part.Sources {
		if !known[file] {
			return fmt.Errorf("it was built with %s, which these sources lack", file)
		}
	}
	for _, name := range []string{part.Kernel, "busybox"} {
		file, err := measure(filepath.Join(directory, name))
		if err != nil {
			return err
		}
		if part.Files[name] != file {
			return fmt.Errorf("%s does not match kernel.json", name)
		}
	}
	return nil
}

// readKernelPart returns the part in directory if these sources produced it for variant.
func readKernelPart(sources, directory, variant string) (kernelPart, error) {
	var part kernelPart
	data, err := os.ReadFile(filepath.Join(directory, "kernel.json"))
	if err == nil {
		err = json.Unmarshal(data, &part)
	}
	if err == nil {
		err = checkKernelPart(part, sources, directory, variant)
	}
	if err != nil {
		return part, fmt.Errorf("the kernel part does not belong to this image: %w", err)
	}
	return part, nil
}

func join(part kernelPart, sources, directory, out, goImage string) error {
	agent, err := os.ReadFile(filepath.Join(sources, "agent/main.go"))
	if err != nil {
		return err
	}
	declared := protocol.FindSubmatch(agent)
	if declared == nil {
		return fmt.Errorf("agent/main.go declares no protocol")
	}
	agentProtocol, err := strconv.Atoi(string(declared[1]))
	if err != nil {
		return err
	}

	joined := image{Format: 1, AgentProtocol: agentProtocol, Initramfs: initramfs, provenance: part.provenance}
	record := func(name string) error {
		file, err := measure(filepath.Join(sources, name))
		joined.Sources[name] = file.SHA256
		return err
	}
	for _, name := range []string{"Dockerfile", "archive.go", "manifest.go"} {
		if err := record(name); err != nil {
			return err
		}
	}
	if err := filepath.WalkDir(filepath.Join(sources, "agent"), func(path string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		name, err := filepath.Rel(sources, path)
		if err != nil || notInput.MatchString(name) {
			return err
		}
		return record(name)
	}); err != nil {
		return err
	}

	kernel, err := os.ReadFile(filepath.Join(directory, part.Kernel))
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(out, part.Kernel), kernel, 0o644); err != nil {
		return err
	}
	packed, err := measure(filepath.Join(out, initramfs))
	if err != nil {
		return err
	}
	golang, err := json.Marshal(map[string]string{"kind": "container", "name": "golang", "reference": goImage})
	if err != nil {
		return err
	}
	joined.Files = map[string]artifact{part.Kernel: part.Files[part.Kernel], initramfs: packed}
	joined.Inputs = append([]json.RawMessage{golang}, part.Inputs...)
	manifest, err := json.MarshalIndent(joined, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(out, "manifest.json"), append(manifest, '\n'), 0o644)
}

func main() {
	if len(os.Args) != 4 && len(os.Args) != 6 {
		fmt.Fprintln(os.Stderr, "usage: manifest SOURCES KERNEL_PART VARIANT [OUTPUT GO_IMAGE]")
		os.Exit(2)
	}
	part, err := readKernelPart(os.Args[1], os.Args[2], os.Args[3])
	if err == nil && len(os.Args) == 6 {
		err = join(part, os.Args[1], os.Args[2], os.Args[4], os.Args[5])
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
