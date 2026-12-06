package provider

import (
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

const webhook = "syntra_webhook_endpoint"

// heldSetup holds webhook writes and gives up waiting after 20ms.
func heldSetup(t *testing.T) (*fakeAPI, *harness) {
	t.Helper()
	api, h := setup(t, attrs{"change_reason": str("Ticket 42"), "approval_timeout": str("20ms")})
	api.holdWebhooks = true
	return api, h
}

// pendingCreate applies a create that is still held at the timeout.
func pendingCreate(t *testing.T, h *harness, config attrs) tftypes.Value {
	t.Helper()
	state := h.mustApply(webhook, tftypes.Value{}, config)
	if !strings.Contains(h.warnings, "is pending") || !strings.Contains(h.warnings, "/api/admin/change-requests/") || !strings.Contains(h.warnings, "Apply again after it is approved") {
		t.Fatalf("timeout warning: %q", h.warnings)
	}
	got := h.fields(state)
	want(t, got, "id", nil)
	want(t, got, "secret", nil)
	if got["change_request_id"] == nil {
		t.Fatal("the change request is not in state")
	}
	return state
}

func TestHeldCreateIsFollowedByTheNextApply(t *testing.T) {
	api, h := heldSetup(t)
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}
	state := pendingCreate(t, h, config)
	posts := api.called("POST /webhooks")

	// The plan is not empty while the request waits: the next apply follows it.
	p, msg := h.plan(webhook, state, config)
	if msg != "" || p.state.IsFullyKnown() {
		t.Fatalf("plan while pending: %q known=%v", msg, p.state.IsFullyKnown())
	}

	// Still pending: the apply fails and keeps the request.
	next, msg := h.apply(webhook, state, config)
	if !strings.Contains(msg, "Webhook endpoint not created") || !strings.Contains(msg, "is waiting for approval") {
		t.Fatalf("second apply while pending: %q", msg)
	}
	if !next.Equal(state) {
		t.Fatal("a failed follow-up changed state")
	}

	// Approved: the same request becomes the endpoint. Nothing is sent again.
	api.decide("applied")
	state = h.mustApply(webhook, state, config)
	got := h.fields(state)
	want(t, got, "change_request_id", nil)
	want(t, got, "secret", nil)
	if got["id"] == nil || api.webhooks[got["id"].(string)] == nil {
		t.Fatalf("id after approval: %v", got["id"])
	}
	if api.called("POST /webhooks") != posts || api.called("PUT /webhooks/") != 0 || len(api.webhooks) != 1 {
		t.Fatalf("writes after the first: %d POST, %d PUT, %d endpoints", api.called("POST /webhooks")-posts, api.called("PUT /webhooks/"), len(api.webhooks))
	}
	h.noChanges(webhook, h.read(webhook, state), config)
}

func TestHeldCreateIsPickedUpByARefresh(t *testing.T) {
	api, h := heldSetup(t)
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}
	state := pendingCreate(t, h, config)

	// Pending: a refresh changes nothing.
	if !h.read(webhook, state).Equal(state) {
		t.Fatal("a refresh changed a pending create")
	}

	api.decide("applied")
	state = h.read(webhook, state)
	got := h.fields(state)
	want(t, got, "change_request_id", nil)
	want(t, got, "name", "siem")
	if got["id"] == nil {
		t.Fatal("no id after approval")
	}
	h.noChanges(webhook, state, config)
}

func TestHeldCreateNotAppliedIsRequestedAgain(t *testing.T) {
	for _, status := range []string{"rejected", "withdrawn", "expired", "invalidated"} {
		t.Run(status, func(t *testing.T) {
			api, h := heldSetup(t)
			config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}
			state := pendingCreate(t, h, config)
			posts := api.called("POST /webhooks")

			api.decide(status)
			if !h.read(webhook, state).IsNull() {
				t.Fatalf("a create that was %s is still in state", status)
			}
			if !strings.Contains(h.warnings, "was "+status) || !strings.Contains(h.warnings, `webhook endpoint "siem"`) {
				t.Fatalf("warning: %q", h.warnings)
			}
			pendingCreate(t, h, config)
			if api.called("POST /webhooks") == posts {
				t.Fatalf("no new request after the first was %s", status)
			}
			if len(api.webhooks) != 0 {
				t.Fatalf("%d endpoints", len(api.webhooks))
			}
		})
	}
}

func TestHeldChangeWaitThatFailsIsRecorded(t *testing.T) {
	api, h := heldSetup(t)
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}

	// The change request cannot be read: the create is recorded, not lost.
	api.changesDown = true
	state := h.mustApply(webhook, tftypes.Value{}, config)
	if !strings.Contains(h.warnings, "Change request not read") || !strings.Contains(h.warnings, "failed: 503") || !strings.Contains(h.warnings, `webhook endpoint "siem"`) {
		t.Fatalf("warning: %q", h.warnings)
	}
	got := h.fields(state)
	want(t, got, "id", nil)
	if got["change_request_id"] == nil {
		t.Fatal("the change request is not in state")
	}
	posts := api.called("POST /webhooks")

	// A refresh that cannot read it fails and changes nothing.
	if next, msg := h.tryRead(webhook, state); !strings.Contains(msg, "failed: 503") || !next.Equal(state) {
		t.Fatalf("refresh while the request cannot be read: %q", msg)
	}

	// Readable and approved: the same request becomes the endpoint.
	api.changesDown = false
	api.decide("applied")
	state = h.mustApply(webhook, state, config)
	if h.fields(state)["id"] == nil || api.called("POST /webhooks") != posts || len(api.webhooks) != 1 {
		t.Fatalf("after approval: id %v, %d more POST, %d endpoints", h.fields(state)["id"], api.called("POST /webhooks")-posts, len(api.webhooks))
	}
	h.noChanges(webhook, h.read(webhook, state), config)

	// An update whose wait fails keeps its request, and is not sent again.
	config["url"] = str("https://siem.example/v2")
	api.changesDown = true
	state, msg := h.apply(webhook, state, config)
	if !strings.Contains(msg, "Webhook endpoint not updated") || !strings.Contains(msg, "The next apply reads change request") {
		t.Fatalf("update while the request cannot be read: %q", msg)
	}
	if h.fields(state)["change_request_id"] == nil {
		t.Fatal("the change request of the update is not in state")
	}
	puts := api.called("PUT /webhooks/")
	api.changesDown = false
	api.decide("applied")
	state = h.mustApply(webhook, state, config)
	want(t, h.fields(state), "url", "https://siem.example/v2")
	if api.called("PUT /webhooks/") != puts {
		t.Fatal("the update was sent a second time")
	}
}

func TestHeldChangeRequestNotFound(t *testing.T) {
	api, h := heldSetup(t)
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}
	state := pendingCreate(t, h, config)
	posts := api.called("POST /webhooks")

	// Another account's token reads no request; nor does a tenant restored to before it.
	api.changes = map[string]row{}
	next, msg := h.tryRead(webhook, state)
	if !strings.Contains(msg, "was not found") || !strings.Contains(msg, `webhook endpoint "siem"`) || !strings.Contains(msg, "terraform state rm") || !next.Equal(state) {
		t.Fatalf("refresh: %q", msg)
	}
	if _, msg := h.apply(webhook, state, config); !strings.Contains(msg, "was not found") {
		t.Fatalf("apply: %q", msg)
	}
	if _, msg := h.apply(webhook, state, nil); !strings.Contains(msg, "was not found") {
		t.Fatalf("destroy: %q", msg)
	}
	if api.called("POST /webhooks") != posts || api.called("DELETE /webhooks/") != 0 {
		t.Fatal("a request that cannot be read was replaced or deleted")
	}
}

func TestHeldCreateChangedWhileWaiting(t *testing.T) {
	api, h := heldSetup(t)
	state := pendingCreate(t, h, attrs{"name": str("siem"), "url": str("https://siem.example/hook")})

	// Approved as requested; the configuration has moved on since.
	api.decide("applied")
	api.holdWebhooks = false
	config := attrs{"name": str("siem"), "url": str("https://siem.example/v2"), "secret_version": number(2)}
	state = h.mustApply(webhook, state, config)
	got := h.fields(state)
	want(t, got, "url", "https://siem.example/v2")
	want(t, got, "secret", "rotated_1")
	want(t, got, "change_request_id", nil)
	if api.called("PUT /webhooks/") != 1 || len(api.webhooks) != 1 {
		t.Fatalf("%d PUT, %d endpoints", api.called("PUT /webhooks/"), len(api.webhooks))
	}
	h.noChanges(webhook, h.read(webhook, state), config)
}

func TestHeldCreateDestroy(t *testing.T) {
	api, h := heldSetup(t)
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}

	// Pending: a token cannot withdraw the request.
	state := pendingCreate(t, h, config)
	if _, msg := h.apply(webhook, state, nil); !strings.Contains(msg, "Withdraw it in the console, then destroy again") || !strings.Contains(msg, `webhook endpoint "siem"`) {
		t.Fatalf("destroy while pending: %q", msg)
	}

	// Withdrawn: there is nothing to delete.
	api.decide("withdrawn")
	h.mustApply(webhook, state, nil)
	if api.called("DELETE /webhooks/") != 0 {
		t.Fatal("a withdrawn create sent a delete")
	}

	// Approved since the last refresh: the endpoint it made is deleted.
	state = pendingCreate(t, h, config)
	api.decide("applied")
	h.mustApply(webhook, state, nil)
	if len(api.webhooks) != 0 {
		t.Fatalf("%d endpoints after destroy", len(api.webhooks))
	}
}

func TestHeldUpdateIsFollowedByTheNextApply(t *testing.T) {
	api, h := setup(t, attrs{"change_reason": str("Ticket 42"), "approval_timeout": str("20ms")})
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}
	state := h.mustApply(webhook, tftypes.Value{}, config)
	id := h.fields(state)["id"].(string)

	api.holdWebhooks = true
	config["url"] = str("https://siem.example/v2")
	state, msg := h.apply(webhook, state, config)
	if !strings.Contains(msg, "Webhook endpoint not updated") || !strings.Contains(msg, "is waiting for approval") || !strings.Contains(msg, "Apply again after it is approved") {
		t.Fatalf("held update: %q", msg)
	}
	got := h.fields(state)
	want(t, got, "id", id)
	want(t, got, "url", "https://siem.example/hook")
	want(t, got, "secret", "first")
	if got["change_request_id"] == nil {
		t.Fatal("the change request is not in state")
	}
	puts := api.called("PUT /webhooks/")

	// Pending: a refresh keeps the request.
	state = h.read(webhook, state)
	if h.fields(state)["change_request_id"] == nil {
		t.Fatal("a refresh dropped a pending request")
	}

	// Approved: the next apply sends nothing.
	api.decide("applied")
	state = h.mustApply(webhook, state, config)
	got = h.fields(state)
	want(t, got, "url", "https://siem.example/v2")
	want(t, got, "change_request_id", nil)
	want(t, got, "secret", "first")
	if api.called("PUT /webhooks/") != puts {
		t.Fatal("the update was sent a second time")
	}
	h.noChanges(webhook, h.read(webhook, state), config)

	// Rejected: a refresh clears the request and the plan shows the change again.
	config["url"] = str("https://siem.example/v3")
	state, _ = h.apply(webhook, state, config)
	api.decide("rejected")
	state = h.read(webhook, state)
	got = h.fields(state)
	want(t, got, "change_request_id", nil)
	want(t, got, "url", "https://siem.example/v2")
	api.holdWebhooks = false
	state = h.mustApply(webhook, state, config)
	want(t, h.fields(state), "url", "https://siem.example/v3")
}
