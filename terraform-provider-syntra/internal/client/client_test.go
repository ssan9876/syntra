package client

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func newTest(t *testing.T, h http.HandlerFunc) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c, err := New(srv.URL+"/", "syntra_pat_test", "test")
	if err != nil {
		t.Fatal(err)
	}
	c.PollInterval = time.Millisecond
	return c
}

func problem(w http.ResponseWriter, status int, kind, title string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	fmt.Fprintf(w, `{"type":"https://syntra.dev/problems/%s","title":%q,"status":%d,"errors":[{"path":"name","message":"in use"}]}`, kind, title, status)
}

func TestNewRefusesAnEndpointThatIsNotAURL(t *testing.T) {
	for _, bad := range []string{"", "acme.example", "ftp://acme.example"} {
		if _, err := New(bad, "t", "test"); err == nil {
			t.Errorf("New(%q) did not fail", bad)
		}
	}
}

func TestDoSendsTheTokenAndDecodes(t *testing.T) {
	c := newTest(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/admin/groups/1" || r.Header.Get("Authorization") != "Bearer syntra_pat_test" {
			t.Errorf("got %s with %q", r.URL.Path, r.Header.Get("Authorization"))
		}
		if !strings.HasPrefix(r.Header.Get("User-Agent"), "terraform-provider-syntra/") {
			t.Errorf("user agent %q", r.Header.Get("User-Agent"))
		}
		fmt.Fprint(w, `{"id":"1"}`)
	})
	var out struct{ ID string }
	if err := c.Do(context.Background(), http.MethodGet, "/groups/1", nil, &out); err != nil || out.ID != "1" {
		t.Fatalf("out %+v err %v", out, err)
	}
}

func TestAProblemNamesTheRequestTheKindAndTheField(t *testing.T) {
	c := newTest(t, func(w http.ResponseWriter, _ *http.Request) { problem(w, 409, "name-taken", "Name in use") })
	err := c.Do(context.Background(), http.MethodPost, "/groups", map[string]string{"name": "Sales"}, nil)
	if !IsKind(err, "name-taken") || IsNotFound(err) {
		t.Fatalf("err %v", err)
	}
	if got, want := err.Error(), "POST /groups failed: 409 Name in use (name: in use)"; got != want {
		t.Fatalf("message %q, want %q", got, want)
	}
}

func TestAnAnswerThatIsNotAProblemStillFails(t *testing.T) {
	c := newTest(t, func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "<html>bad gateway</html>", 502) })
	err := c.Do(context.Background(), http.MethodGet, "/groups/1", nil, nil)
	var p *Problem
	if !errors.As(err, &p) || p.Status != 502 {
		t.Fatalf("err %v", err)
	}
	if IsNotFound(err) {
		t.Fatal("502 read as not found")
	}
}

func TestAHeldWriteIsRetriedWithTheReasonThenFollowed(t *testing.T) {
	var posts, polls int
	c := newTest(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/admin/webhooks":
			posts++
			reason, _ := url.PathUnescape(r.Header.Get("X-Syntra-Change-Reason"))
			if reason == "" {
				problem(w, 409, "change-approval-required", "Reason needed")
				return
			}
			if reason != "Ticket 42: new SIEM" {
				t.Errorf("reason %q", reason)
			}
			w.WriteHeader(202)
			fmt.Fprint(w, `{"status":"pending_approval","changeRequestId":"cr1","links":{"self":"/api/admin/change-requests/cr1"}}`)
		case r.URL.Path == "/api/admin/change-requests/cr1":
			polls++
			if polls < 3 {
				fmt.Fprint(w, `{"id":"cr1","status":"pending","objectId":null}`)
				return
			}
			fmt.Fprint(w, `{"id":"cr1","status":"applied","objectId":"w1"}`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
	})
	c.ChangeReason = "Ticket 42: new SIEM"
	held, err := c.DoHeldable(context.Background(), http.MethodPost, "/webhooks", map[string]string{"name": "siem"}, nil)
	if err != nil || held == nil || held.ChangeRequestID != "cr1" || posts != 2 {
		t.Fatalf("held %+v err %v posts %d", held, err, posts)
	}
	id, err := c.WaitForChange(context.Background(), "cr1")
	if err != nil || id != "w1" || polls != 3 {
		t.Fatalf("id %q err %v polls %d", id, err, polls)
	}
}

func TestAHeldWriteWithoutAReasonSaysWhatToSet(t *testing.T) {
	c := newTest(t, func(w http.ResponseWriter, _ *http.Request) {
		problem(w, 409, "change-approval-required", "Reason needed")
	})
	_, err := c.DoHeldable(context.Background(), http.MethodPost, "/webhooks", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "Set change_reason on the provider") || !IsKind(err, "change-approval-required") {
		t.Fatalf("err %v", err)
	}
}

func TestAWriteThatIsNotHeldIsDecoded(t *testing.T) {
	c := newTest(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(201); fmt.Fprint(w, `{"id":"w1"}`) })
	var out struct{ ID string }
	held, err := c.DoHeldable(context.Background(), http.MethodPost, "/webhooks", nil, &out)
	if err != nil || held != nil || out.ID != "w1" {
		t.Fatalf("held %+v out %+v err %v", held, out, err)
	}
}

func TestWaitForChangeFailsOnARejectionAndOnTheTimeout(t *testing.T) {
	status := "rejected"
	c := newTest(t, func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"id":"cr1","status":%q,"objectId":null}`, status)
	})
	_, err := c.WaitForChange(context.Background(), "cr1")
	var held *ErrHeld
	if !errors.As(err, &held) || held.Status != "rejected" || !strings.Contains(err.Error(), "change request cr1 was rejected") {
		t.Fatalf("err %v", err)
	}

	status = "pending"
	c.ApprovalTimeout = 10 * time.Millisecond
	_, err = c.WaitForChange(context.Background(), "cr1")
	if !errors.As(err, &held) || held.Status != "pending" || !strings.Contains(err.Error(), "/api/admin/change-requests/cr1") {
		t.Fatalf("err %v", err)
	}
}

func TestPagesWalksEveryPageUnderTheRoutesKey(t *testing.T) {
	const total = 230
	var asked []string
	c := newTest(t, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		asked = append(asked, q.Get("page")+"/"+q.Get("pageSize")+"/"+q.Get("q"))
		var page, size int
		fmt.Sscan(q.Get("page"), &page)
		fmt.Sscan(q.Get("pageSize"), &size)
		rows := []map[string]int{}
		for i := (page - 1) * size; i < page*size && i < total; i++ {
			rows = append(rows, map[string]int{"n": i})
		}
		json.NewEncoder(w).Encode(map[string]any{"groups": rows, "total": total, "page": page, "pageSize": size})
	})
	seen := 0
	err := c.Pages(context.Background(), "/groups", url.Values{"q": {"sales"}}, "groups", func(json.RawMessage) (bool, error) {
		seen++
		return true, nil
	})
	if err != nil || seen != total || strings.Join(asked, " ") != "1/100/sales 2/100/sales 3/100/sales" {
		t.Fatalf("seen %d asked %v err %v", seen, asked, err)
	}

	// Stops when told to, and fails when the key is missing.
	asked, seen = nil, 0
	_ = c.Pages(context.Background(), "/groups", nil, "groups", func(json.RawMessage) (bool, error) { seen++; return seen < 5, nil })
	if seen != 5 || len(asked) != 1 {
		t.Fatalf("seen %d asked %v", seen, asked)
	}
	if err := c.Pages(context.Background(), "/groups", nil, "rows", func(json.RawMessage) (bool, error) { return true, nil }); err == nil || !strings.Contains(err.Error(), `no "rows"`) {
		t.Fatalf("err %v", err)
	}
}
