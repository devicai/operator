//go:build operator_fixture

package main

import (
	"os"
	"strconv"
	"testing"

	"github.com/hetznercloud/hcloud-go/v2/hcloud"
)

// Only the integration test binary accepts a loopback port. The production
// helper has no configurable endpoint, environment variables or test flags.
func TestMain(_ *testing.M) {
	raw, err := os.ReadFile(os.Args[0] + ".port")
	port, parseErr := strconv.ParseUint(string(raw), 10, 16)
	if err != nil || parseErr != nil || port == 0 {
		os.Exit(1)
	}
	execute(hcloud.WithEndpoint("http://127.0.0.1:" + strconv.Itoa(int(port))))
}
