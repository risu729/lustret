package main

import (
	"slices"
	"strings"
	"testing"
)

// Synthetic status text only. Never inspect or change the test process's privileges.
func roleStatus(id string) string {
	ids := strings.Join([]string{id, id, id, id}, "\t")
	return "Uid:\t" + ids + "\nGid:\t" + ids + "\nGroups:\t\n" +
		"CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\n" +
		"CapEff:\t0000000000000000\nCapBnd:\t0000000000000000\n" +
		"CapAmb:\t0000000000000000\nNoNewPrivs:\t1\n"
}

func TestExactRole(t *testing.T) {
	for _, id := range []string{"10001", "10002"} {
		status := "Name:\trole\nUmask:\t0022\n" + roleStatus(id) + "Seccomp:\t2\n"
		if !validStatus([]byte(status), id) {
			t.Fatalf("refused expected role %s", id)
		}
		for _, key := range []string{"Uid", "Gid"} {
			for col := range 4 {
				fields := []string{id, id, id, id}
				fields[col] = "0"
				changed := strings.Replace(status, key+":\t"+strings.Repeat(id+"\t", 3)+id,
					key+":\t"+strings.Join(fields, "\t"), 1)
				if validStatus([]byte(changed), id) {
					t.Errorf("accepted %s with a different %s column %d", id, key, col)
				}
			}
		}
	}
	for _, pair := range [][2]string{{"10001", "10002"}, {"10002", "10001"}, {"0", "0"}, {"10003", "10003"}} {
		if validStatus([]byte(roleStatus(pair[0])), pair[1]) {
			t.Errorf("accepted status for %s as %s", pair[0], pair[1])
		}
	}
}

func TestEachRequiredField(t *testing.T) {
	const id = "10001"
	status := roleStatus(id)
	for line := range strings.Lines(status) {
		key, _, _ := strings.Cut(line, ":")
		for _, replacement := range []string{
			"", line + line, key + ":\t0\n" + line, " " + line,
			strings.Replace(line, ":", " :", 1), "Other:\t" + line,
		} {
			if validStatus([]byte(strings.Replace(status, line, replacement, 1)), id) {
				t.Errorf("accepted missing, malformed or duplicate %s: %q", key, replacement)
			}
		}
		var invalid []string
		switch key {
		case "Uid", "Gid":
			invalid = []string{
				"", "10001 10001 10001", "10001 10001 10001 10001 10001",
				"10001 10001 10001 010001", "10001 10001 10001 +10001",
			}
		case "Groups":
			invalid = []string{"0", "10001", "10001 10002", "-", "\u00a0"}
		case "NoNewPrivs":
			invalid = []string{"", "0", "2", "01", "1 1"}
		default:
			invalid = []string{
				"", "0", "000000000000000", "00000000000000000", "0000000000000001",
				"8000000000000000", "000000000000000g", "0000000000000000 0",
			}
		}
		for _, value := range invalid {
			if validStatus([]byte(strings.Replace(status, line, key+":\t"+value+"\n", 1)), id) {
				t.Errorf("accepted malformed or unsafe %s %q", key, value)
			}
		}
	}
}

func TestBoundedStatus(t *testing.T) {
	const id = "10002"
	status := roleStatus(id)
	suffix := "Extra:\t"
	atLimit := status + suffix + strings.Repeat("x", (64<<10)-len(status)-len(suffix)-1) + "\n"
	if !validStatus([]byte(atLimit), id) {
		t.Fatal("rejected a complete status exactly at the size limit")
	}
	for _, raw := range []string{
		"", strings.TrimSuffix(status, "\n"), "Name:\tx\x00y\n" + status,
		status + "Name:\tx\r\n", strings.Replace(atLimit, suffix, suffix+"x", 1),
	} {
		if validStatus([]byte(raw), id) {
			t.Errorf("accepted malformed status of length %d", len(raw))
		}
	}
}

func TestFixedCommands(t *testing.T) {
	id := strings.Repeat("abcdefghijklmnop", 2)
	sum := strings.Repeat("0123456789abcdef", 4)
	for _, tc := range []struct {
		args       []string
		path, role string
	}{
		{[]string{"supervisor"}, "/opt/lustret/supervisor", "10001"},
		{[]string{"browse"}, "/opt/lustret/browse", "10001"},
		{[]string{"files"}, "/opt/lustret/files", "10001"},
		{[]string{"pateat", "check", "0.0.1", id, sum, "1"}, "/opt/lustret/pateat", "10002"},
		{[]string{"pateat", "install", "65535.65535.65535", id, sum, "26214400"}, "/opt/lustret/pateat", "10002"},
		{[]string{"view", "0f8fad5b-d9cb-469f-a165-70867728950e"}, "/opt/lustret/view", "10001"},
		{[]string{"desk", sum}, "/opt/lustret/selkies", "10001"},
	} {
		path, role := command(tc.args)
		if path != tc.path || role != tc.role {
			t.Errorf("%s returned %q, %q", tc.args[0], path, role)
		}
	}
}

func TestRejectedCommands(t *testing.T) {
	base := []string{"pateat", "check", "1.2.3", strings.Repeat("a", 32), strings.Repeat("f", 64), "10"}
	reject := func(args []string) {
		t.Helper()
		if path, role := command(args); path != "" || role != "" {
			t.Errorf("accepted arguments %q", args)
		}
	}
	for _, args := range [][]string{
		nil,
		{"supervisor", "--help"},
		{"browse", "serve"},
		{"/opt/lustret/supervisor"},
		{"pateat"},
		{"files", "/files/in"},
		{"view"},
		{"view", "../0f8fad5b-d9cb-469f-a165-70867728950e"},
		{"desk"},
		{"desk", base[4][:63]},
		{"desk", base[4][:63] + "F"},
		{"desk", base[4] + "\n"},
		{"desk", base[4], "--port"},
		base[:5], append(slices.Clone(base), "extra"),
	} {
		reject(args)
	}
	for index, values := range [][]string{
		{"/opt/lustret/pateat", "supervisor", "other"},
		{"run", "CHECK", "--install"},
		{"1.2", "v1.2.3", "0.0.0", "1.2.3.4", "1.65536.0", "01.2.3"},
		{base[3][:31], base[3] + "a", "q" + base[3][1:]},
		{base[4][:63], base[4] + "0", "F" + base[4][1:]},
		{"0", "-1", "01", "+1", "26214401", "18446744073709551616"},
	} {
		for _, value := range append(values, "", base[index]+"\x00", "../other") {
			args := slices.Clone(base)
			args[index] = value
			reject(args)
		}
	}
}
