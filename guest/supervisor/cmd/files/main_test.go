package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestReportsOnlyCompleteFiles(t *testing.T) {
	directory := t.TempDir()
	for name, content := range map[string]string{
		"empty.txt": "", "結果 (1).pdf": "synthetic", "Unconfirmed 1.crdownload": "part",
		".selkies-upload-0123456789abcdef.part": "part",
	} {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(directory, "directory"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(directory, "link")); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	if err := report(directory, &output); err != nil {
		t.Fatal(err)
	}
	const want = `{"name":"empty.txt","bytes":0}` + "\n" + `{"name":"結果 (1).pdf","bytes":9}` + "\n"
	if output.String() != want {
		t.Fatalf("reported %s", output.String())
	}
	if report(filepath.Join(directory, "missing"), &output) == nil {
		t.Fatal("reported a missing directory")
	}
}
