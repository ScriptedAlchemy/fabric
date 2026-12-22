package main

import (
	"archive/tar"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"testing"
)

func encodeEnvelope(files map[string]string) string {
	data, err := json.Marshal(files)
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(data)
}

func jitFiles() map[string]string {
	return map[string]string{
		".runner":                base64.StdEncoding.EncodeToString([]byte(`{"ephemeral":"True","disableUpdate":true,"workFolder":"_work"}`)),
		".credentials":           base64.StdEncoding.EncodeToString([]byte("credential-fixture")),
		".credentials_rsaparams": base64.StdEncoding.EncodeToString([]byte("private-key-fixture")),
	}
}

func TestJITArchiveHasOnlyPrivateRegistrationFiles(t *testing.T) {
	files := jitFiles()
	data, err := jitTar(encodeEnvelope(files))
	if err != nil {
		t.Fatal(err)
	}
	r := tar.NewReader(bytes.NewReader(data))
	for _, name := range []string{".runner", ".credentials", ".credentials_rsaparams"} {
		header, err := r.Next()
		if err != nil || header.Name != name || header.Mode != 0600 || header.Typeflag != tar.TypeReg {
			t.Fatalf("entry %s: header %+v, err %v", name, header, err)
		}
		content, err := io.ReadAll(r)
		if err != nil || base64.StdEncoding.EncodeToString(content) != files[name] {
			t.Fatalf("entry %s did not round trip", name)
		}
	}
	if _, err := r.Next(); err != io.EOF {
		t.Fatalf("unexpected entry: %v", err)
	}
	for _, content := range []string{
		`{}`, `null`, `{".runner":"bm8=",".runner":"bm8=",".credentials":"bm8=",".credentials_rsaparams":"bm8="}`,
		`{".runner":"bm8=",".credentials":"bm8=","../.credentials_rsaparams":"bm8="}`,
	} {
		if _, err := jitTar(base64.StdEncoding.EncodeToString([]byte(content))); err == nil {
			t.Fatal("accepted invalid schema")
		}
	}
	for key, value := range map[string]string{"extra": "eA==", ".credentials": "?", ".credentials_rsaparams": ""} {
		files := jitFiles()
		files[key] = value
		if _, err := jitTar(encodeEnvelope(files)); err == nil {
			t.Fatalf("accepted invalid file %s", key)
		}
	}
	for _, settings := range []string{
		`{"ephemeral":false,"disableUpdate":true,"workFolder":"_work"}`,
		`{"ephemeral":true,"disableUpdate":"false","workFolder":"_work"}`,
		`{"ephemeral":true,"disableUpdate":true,"workFolder":"/tmp"}`,
	} {
		files := jitFiles()
		files[".runner"] = base64.StdEncoding.EncodeToString([]byte(settings))
		if _, err := jitTar(encodeEnvelope(files)); err == nil {
			t.Fatal("accepted unsafe runner settings")
		}
	}
}
