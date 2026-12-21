// operator-hcloud handles one bounded request from the controller over stdin.
// No URLs, SDK errors, credentials or cloud-init data are returned to the caller.
package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/hetznercloud/hcloud-go/v2/hcloud"
)

type request struct {
	Operation  string
	Token      string
	Name       string
	Deployment string
	Nonce      string
	Location   string
	Flavor     string
	ImageID    int64 `json:"imageId,string"`
	NetworkID  int64 `json:"networkId,string"`
	FirewallID int64 `json:"firewallId,string"`
	ServerID   int64 `json:"serverId,string,omitempty"`
	UserData   string
}

type result struct {
	Outcome string `json:"outcome"`
	ID      string `json:"id,omitempty"`
	Status  string `json:"status,omitempty"`
	ImageID string `json:"imageId,omitempty"`
	Code    int    `json:"code,omitempty"`
}

var unknown = result{Outcome: "unknown"}

func main() { execute() }

func execute(options ...hcloud.ClientOption) {
	if len(os.Args) == 2 && os.Args[1] == "--protocol" {
		_, _ = os.Stdout.WriteString("1\n")
		return
	}
	var q request
	dec := json.NewDecoder(io.LimitReader(os.Stdin, 64<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&q) != nil || dec.Decode(new(any)) != io.EOF || q.Token == "" {
		os.Exit(1)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = json.NewEncoder(os.Stdout).Encode(run(ctx, client(q.Token, options...), q))
}

func client(token string, options ...hcloud.ClientOption) *hcloud.Client {
	return hcloud.NewClient(append(options,
		hcloud.WithToken(token),
		// Even a 502 can arrive after a billable create. Only the pool may retry.
		hcloud.WithRetryOpts(hcloud.RetryOpts{MaxRetries: 0}),
		hcloud.WithHTTPClient(&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}),
	)...)
}

func (q request) labels() map[string]string {
	return map[string]string{"operator_deployment": q.Deployment, "operator_worker": q.Name, "operator_nonce": q.Nonce}
}

// Ownership must match even when a previous launch with this name existed.
// An incomplete boot may lack its image or network. Require these for admission,
// but allow cleanup of a verified, failed build.
func (q request) owns(s *hcloud.Server) bool {
	if s == nil || s.ID <= 0 || (q.ServerID != 0 && s.ID != q.ServerID) || s.Name != q.Name ||
		s.Location == nil || s.Location.Name != q.Location {
		return false
	}
	for k, v := range q.labels() {
		if s.Labels[k] != v {
			return false
		}
	}
	return true
}

func (q request) ready(s *hcloud.Server) bool {
	if s.Status != hcloud.ServerStatusRunning || s.Image == nil || s.Image.ID != q.ImageID ||
		s.ServerType == nil || s.ServerType.Name != q.Flavor {
		return false
	}
	network := false
	for _, n := range s.PrivateNet {
		if n.Network != nil && n.Network.ID == q.NetworkID {
			network = true
		}
	}
	for _, f := range s.PublicNet.Firewalls {
		if f != nil && f.Firewall.ID == q.FirewallID && f.Status == hcloud.FirewallStatusApplied {
			return network
		}
	}
	return false
}

func create(ctx context.Context, c *hcloud.Client, q request) result {
	if q.ServerID != 0 || q.UserData == "" {
		return unknown
	}
	res, resp, err := c.Server.Create(ctx, hcloud.ServerCreateOpts{
		Name: q.Name, ServerType: &hcloud.ServerType{Name: q.Flavor}, Location: &hcloud.Location{Name: q.Location},
		Image: &hcloud.Image{ID: q.ImageID}, Networks: []*hcloud.Network{{ID: q.NetworkID}},
		Firewalls: []*hcloud.ServerCreateFirewall{{Firewall: hcloud.Firewall{ID: q.FirewallID}}},
		Labels:    q.labels(), UserData: q.UserData,
	})
	if err != nil {
		// A conflict or a malformed error is not proof of absence.
		if resp != nil && resp.StatusCode >= 400 && resp.StatusCode < 500 {
			switch {
			case hcloud.IsError(err, hcloud.ErrorCodeResourceUnavailable, hcloud.ErrorCodeInvalidInput, hcloud.ErrorCodeNotFound):
				return result{Outcome: "unavailable", Code: resp.StatusCode}
			case hcloud.IsError(err, hcloud.ErrorCodeUnauthorized, hcloud.ErrorCodeForbidden, hcloud.ErrorCodeRateLimitExceeded, hcloud.ErrorCodeResourceLimitExceeded):
				return result{Outcome: "rejected", Code: resp.StatusCode}
			}
		}
		return unknown
	}
	if !q.owns(res.Server) {
		return unknown
	}
	return result{Outcome: "created", ID: strconv.FormatInt(res.Server.ID, 10)}
}

func run(ctx context.Context, c *hcloud.Client, q request) result {
	if q.Nonce == "" || q.Deployment == "" || q.Name == "" || q.Location == "" || q.Flavor == "" || q.ImageID <= 0 || q.NetworkID <= 0 || q.FirewallID <= 0 {
		return unknown
	}
	var s *hcloud.Server
	switch q.Operation {
	case "create":
		return create(ctx, c, q)
	case "find":
		servers, resp, err := c.Server.List(ctx, hcloud.ServerListOpts{Name: q.Name})
		if err != nil || resp == nil || len(servers) > 1 || (resp.Meta.Pagination != nil && resp.Meta.Pagination.NextPage != 0) {
			return unknown
		}
		if len(servers) == 0 {
			return result{Outcome: "absent"}
		}
		s = servers[0]
	case "get", "destroy":
		if q.ServerID <= 0 {
			return unknown
		}
		node, resp, err := c.Server.GetByID(ctx, q.ServerID)
		if err != nil {
			return unknown
		}
		if node == nil && resp != nil && resp.StatusCode == 404 {
			return result{Outcome: "absent"}
		}
		s = node
	default:
		return unknown
	}
	if !q.owns(s) {
		return unknown
	}
	if q.Operation == "destroy" {
		if s.Status != hcloud.ServerStatusDeleting {
			if _, _, err := c.Server.DeleteWithResult(ctx, s); err != nil {
				return unknown
			}
		}
		// Confirm absence separately on a subsequent reconciliation tick.
		return result{Outcome: "deleting"}
	}
	r := result{Outcome: "found", ID: strconv.FormatInt(s.ID, 10), Status: "BUILD"}
	if q.ready(s) {
		r.Status = "ACTIVE"
		r.ImageID = strconv.FormatInt(s.Image.ID, 10)
	}
	return r
}
