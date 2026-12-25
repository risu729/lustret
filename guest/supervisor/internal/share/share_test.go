package share

import "testing"

func TestTellsAMountFromADirectory(t *testing.T) {
	t.Parallel()
	directory := t.TempDir()
	for _, test := range []struct {
		path, parent  string
		mounted, bare bool
	}{
		{"/proc", "/", true, false},
		{directory, directory, false, true},
		{directory + "/missing", directory, false, false},
	} {
		if Mounted(test.path, test.parent) != test.mounted || Bare(test.path, test.parent) != test.bare {
			t.Errorf("wrong answer for %s", test.path)
		}
	}
}
