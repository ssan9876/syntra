// Package client talks to the Syntra administration API.
package client

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	adminPrefix      = "/api/admin"
	reasonHeader     = "X-Syntra-Change-Reason"
	approvalRequired = "change-approval-required"
)

// Client is one tenant's administration API, authenticated with an API token.
type Client struct {
	base         *url.URL
	token        string
	userAgent    string
	http         *http.Client
	ChangeReason string
	// ApprovalTimeout is how long an apply waits for a held change.
	ApprovalTimeout time.Duration
	// PollInterval is the wait between reads of a held change.
	PollInterval time.Duration
}

// New returns a client for the tenant at endpoint, such as
// https://acme.syntra.example.
func New(endpoint, token, version string) (*Client, error) {
	base, err := url.Parse(strings.TrimRight(endpoint, "/"))
	if err != nil {
		return nil, fmt.Errorf("endpoint %q is not a URL: %w", endpoint, err)
	}
	if (base.Scheme != "https" && base.Scheme != "http") || base.Host == "" {
		return nil, fmt.Errorf("endpoint %q must be an http or https URL", endpoint)
	}
	return &Client{
		base:            base,
		token:           token,
		userAgent:       "terraform-provider-syntra/" + version,
		http:            &http.Client{Timeout: 60 * time.Second},
		ApprovalTimeout: 10 * time.Minute,
		PollInterval:    5 * time.Second,
	}, nil
}

// FieldError names one field the API refused.
type FieldError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Problem is an RFC 9457 answer from the API.
type Problem struct {
	Type   string       `json:"type"`
	Title  string       `json:"title"`
	Status int          `json:"status"`
	Detail string       `json:"detail"`
	Errors []FieldError `json:"errors"`
	Method string       `json:"-"`
	Path   string       `json:"-"`
	// Body is the answer as sent, for members a problem type adds.
	Body []byte `json:"-"`
}

// Kind is the last segment of the problem type, such as "name-taken".
func (p *Problem) Kind() string {
	return p.Type[strings.LastIndex(p.Type, "/")+1:]
}

func (p *Problem) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s failed: %d", p.Method, p.Path, p.Status)
	if p.Title != "" {
		fmt.Fprintf(&b, " %s", p.Title)
	}
	if p.Detail != "" && p.Detail != p.Title {
		fmt.Fprintf(&b, ". %s", p.Detail)
	}
	for _, e := range p.Errors {
		if e.Path == "" {
			fmt.Fprintf(&b, " (%s)", e.Message)
		} else {
			fmt.Fprintf(&b, " (%s: %s)", e.Path, e.Message)
		}
	}
	return b.String()
}

// IsNotFound reports whether err is a 404 from the API.
func IsNotFound(err error) bool {
	var p *Problem
	return errors.As(err, &p) && p.Status == http.StatusNotFound
}

// IsKind reports whether err is a problem of the given kind.
func IsKind(err error, kind string) bool {
	var p *Problem
	return errors.As(err, &p) && p.Kind() == kind
}

// HeldChange is the 202 answer of a write held for a second administrator.
type HeldChange struct {
	Status          string `json:"status"`
	ChangeRequestID string `json:"changeRequestId"`
	Links           struct {
		Self string `json:"self"`
	} `json:"links"`
}

// ChangeRequest is a held change as its requester may read it.
type ChangeRequest struct {
	ID           string  `json:"id"`
	Summary      string  `json:"summary"`
	Status       string  `json:"status"`
	ClosedReason *string `json:"closedReason"`
	ObjectID     *string `json:"objectId"`
}

// ErrHeld is returned when a held change is still pending at the timeout.
type ErrHeld struct {
	ChangeRequestID string
	Link            string
	Status          string
}

func (e *ErrHeld) Error() string {
	if e.Status == "pending" {
		return fmt.Sprintf("change request %s is waiting for approval: %s", e.ChangeRequestID, e.Link)
	}
	return fmt.Sprintf("change request %s was %s: %s", e.ChangeRequestID, e.Status, e.Link)
}

func (c *Client) send(ctx context.Context, method, path string, body any, headers map[string]string) (*http.Response, []byte, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, nil, err
		}
		reader = bytes.NewReader(raw)
	}
	full := c.base.String() + adminPrefix + path
	req, err := http.NewRequestWithContext(ctx, method, full, reader)
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.userAgent)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("%s %s failed: %w", method, path, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return nil, nil, fmt.Errorf("%s %s failed: %w", method, path, err)
	}
	if res.StatusCode >= 400 {
		p := &Problem{Method: method, Path: path, Body: raw}
		if json.Unmarshal(raw, p) != nil || p.Status == 0 {
			p.Status = res.StatusCode
			p.Title = http.StatusText(res.StatusCode)
		}
		return res, raw, p
	}
	return res, raw, nil
}

func decode(method, path string, raw []byte, out any) error {
	if out == nil || len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s %s failed: answer is not the expected JSON: %w", method, path, err)
	}
	return nil
}

// Do sends one request and decodes a 2xx answer into out.
func (c *Client) Do(ctx context.Context, method, path string, body, out any) error {
	_, raw, err := c.send(ctx, method, path, body, nil)
	if err != nil {
		return err
	}
	return decode(method, path, raw, out)
}

// DoHeldable sends a write that Change control may hold. A nil HeldChange
// means the write was applied and out is filled.
//
// When the API asks for a reason and ChangeReason is set, the write is sent
// once more with it.
func (c *Client) DoHeldable(ctx context.Context, method, path string, body, out any) (*HeldChange, error) {
	res, raw, err := c.send(ctx, method, path, body, nil)
	if IsKind(err, approvalRequired) {
		if c.ChangeReason == "" {
			return nil, fmt.Errorf("%w. Set change_reason on the provider", err)
		}
		res, raw, err = c.send(ctx, method, path, body, map[string]string{reasonHeader: url.PathEscape(c.ChangeReason)})
	}
	if err != nil {
		return nil, err
	}
	if res.StatusCode == http.StatusAccepted {
		held := &HeldChange{}
		if err := decode(method, path, raw, held); err != nil {
			return nil, err
		}
		if held.ChangeRequestID == "" {
			return nil, fmt.Errorf("%s %s failed: held change has no id", method, path)
		}
		return held, nil
	}
	return nil, decode(method, path, raw, out)
}

// ChangeRequest reads a held change this token's account requested.
func (c *Client) ChangeRequest(ctx context.Context, id string) (*ChangeRequest, error) {
	out := &ChangeRequest{}
	return out, c.Do(ctx, http.MethodGet, "/change-requests/"+url.PathEscape(id), nil, out)
}

// Link is the API address of a change request.
func (c *Client) Link(id string) string {
	return c.base.String() + adminPrefix + "/change-requests/" + id
}

// WaitForChange polls a held change until it is final or ApprovalTimeout
// passes. It returns the id of the object the change created or changed.
func (c *Client) WaitForChange(ctx context.Context, id string) (string, error) {
	deadline := time.Now().Add(c.ApprovalTimeout)
	for {
		cr, err := c.ChangeRequest(ctx, id)
		if err != nil {
			return "", err
		}
		switch cr.Status {
		case "applied":
			if cr.ObjectID == nil || *cr.ObjectID == "" {
				return "", fmt.Errorf("change request %s was applied without an object id", id)
			}
			return *cr.ObjectID, nil
		case "pending":
		default:
			return "", &ErrHeld{ChangeRequestID: id, Link: c.Link(id), Status: cr.Status}
		}
		left := time.Until(deadline)
		if left <= 0 {
			return "", &ErrHeld{ChangeRequestID: id, Link: c.Link(id), Status: "pending"}
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(min(c.PollInterval, left)):
		}
	}
}

// Pages walks a paged list, calling each with every row until it returns
// false. rowsKey is the member the route returns its rows under.
func (c *Client) Pages(ctx context.Context, path string, query url.Values, rowsKey string, each func(json.RawMessage) (bool, error)) error {
	const pageSize = 100
	for page := 1; ; page++ {
		q := url.Values{}
		for k, v := range query {
			q[k] = v
		}
		q.Set("page", fmt.Sprint(page))
		q.Set("pageSize", fmt.Sprint(pageSize))
		var body map[string]json.RawMessage
		if err := c.Do(ctx, http.MethodGet, path+"?"+q.Encode(), nil, &body); err != nil {
			return err
		}
		raw, ok := body[rowsKey]
		if !ok {
			return fmt.Errorf("GET %s failed: answer has no %q", path, rowsKey)
		}
		var rows []json.RawMessage
		if err := json.Unmarshal(raw, &rows); err != nil {
			return fmt.Errorf("GET %s failed: %q is not a list: %w", path, rowsKey, err)
		}
		for _, row := range rows {
			more, err := each(row)
			if err != nil || !more {
				return err
			}
		}
		var total int
		_ = json.Unmarshal(body["total"], &total)
		if len(rows) == 0 || page*pageSize >= total {
			return nil
		}
	}
}
