package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/hetznercloud/hcloud-go/v2/hcloud"
)

func machine() request {
	return request{Name: "os-abc", Location: "fsn1", Deployment: "qa", Nonce: "one", Token: "test", ImageID: 4567, NetworkID: 101, FirewallID: 99, Flavor: "cx33", UserData: "#cloud-config\n"}
}

func mock(t *testing.T, handler http.HandlerFunc) *hcloud.Client {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return client(machine().Token, hcloud.WithEndpoint(srv.URL))
}

func TestCreateErrorsAreNeverRetried(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
		want   result
	}{
		{502, "bad_gateway", unknown},
		{409, "conflict", unknown},
		{409, "uniqueness_error", unknown},
		{503, "resource_unavailable", unknown},
		{422, "resource_unavailable", result{Outcome: "unavailable", Code: 422}},
		{403, "forbidden", result{Outcome: "rejected", Code: 403}},
		{429, "rate_limit_exceeded", result{Outcome: "rejected", Code: 429}},
		{401, "unauthorized", result{Outcome: "rejected", Code: 401}},
		{400, "unknown_error", unknown},
	} {
		t.Run(fmt.Sprintf("%d_%s", tc.status, tc.code), func(t *testing.T) {
			var requests atomic.Int32
			c := mock(t, func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				if r.Method != "POST" || r.URL.Path != "/servers" {
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				fmt.Fprintf(w, `{"error":{"code":%q,"message":"private details"}}`, tc.code)
			})
			q := machine()
			q.Operation = "create"
			if got := run(t.Context(), c, q); got != tc.want || requests.Load() != 1 {
				t.Fatalf("got %+v after %d requests", got, requests.Load())
			}
		})
	}
}

func server(q request) map[string]any {
	return map[string]any{
		"id": int64(9007199254740993), "name": q.Name, "labels": q.labels(), "status": "running",
		"location": map[string]string{"name": q.Location}, "server_type": map[string]string{"name": q.Flavor},
		"image": map[string]int64{"id": q.ImageID}, "private_net": []map[string]int64{{"network": q.NetworkID}},
		"public_net": map[string]any{"firewalls": []map[string]any{{"id": q.FirewallID, "status": "applied"}}},
	}
}

func TestOwnershipRequiredEvenForCleanup(t *testing.T) {
	for _, tc := range []struct {
		field string
		value any
	}{
		{"name", "different"}, {"id", 1}, {"location", map[string]string{"name": "other"}},
		{"labels", map[string]string{"operator_worker": "os-abc", "operator_nonce": "old", "operator_deployment": "qa"}},
		{"labels", nil},
	} {
		t.Run(tc.field, func(t *testing.T) {
			q := machine()
			q.Operation = "destroy"
			q.ServerID = 9007199254740993
			s := server(q)
			s[tc.field] = tc.value
			c := mock(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method != "GET" {
					t.Error("unsafe delete")
				}
				json.NewEncoder(w).Encode(map[string]any{"server": s})
			})
			if got := run(t.Context(), c, q); got != unknown {
				t.Fatalf("accepted unrelated server: %+v", got)
			}
		})
	}
}

func TestReadinessRequiresFullTarget(t *testing.T) {
	for _, tc := range []struct {
		field string
		value any
	}{
		{"status", "initializing"}, {"image", nil}, {"server_type", map[string]string{"name": "other"}},
		{"private_net", []map[string]int{{"network": 111}}},
		{"public_net", map[string]any{"firewalls": []map[string]any{{"id": 99, "status": "pending"}}}},
		{"public_net", map[string]any{"firewalls": []map[string]any{{"id": 95, "status": "applied"}}}},
	} {
		t.Run(tc.field, func(t *testing.T) {
			q := machine()
			q.Operation = "find"
			s := server(q)
			s[tc.field] = tc.value
			c := mock(t, func(w http.ResponseWriter, r *http.Request) {
				json.NewEncoder(w).Encode(map[string]any{"servers": []any{s}})
			})
			if got := run(t.Context(), c, q); got.Status != "BUILD" || got.ImageID != "" {
				t.Fatalf("unexpected readiness: %+v", got)
			}
		})
	}
}

func TestAmbiguousList(t *testing.T) {
	q := machine()
	q.Operation = "find"
	c := mock(t, func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"servers": []any{server(q), server(q)}})
	})
	if got := run(t.Context(), c, q); got != unknown {
		t.Fatalf("adopted ambiguous match: %+v", got)
	}
}

func TestCreateChecksResponseIdentity(t *testing.T) {
	for _, tc := range []struct {
		nonce string
		want  result
	}{
		{"one", result{Outcome: "created", ID: "9007199254740993"}}, {"unrelated", unknown},
	} {
		t.Run(tc.nonce, func(t *testing.T) {
			q := machine()
			q.Operation = "create"
			returned := q
			returned.Nonce = tc.nonce
			c := mock(t, func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusCreated)
				json.NewEncoder(w).Encode(map[string]any{"server": server(returned), "action": map[string]any{"id": 1, "status": "running"}})
			})
			if got := run(t.Context(), c, q); got != tc.want {
				t.Fatalf("unexpected result %+v", got)
			}
		})
	}
}
