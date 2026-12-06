package provider

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
)

type row = map[string]any

// fakeAPI is the part of the Syntra administration API the provider uses,
// in memory, answering with the shapes apps/api/openapi.json publishes.
type fakeAPI struct {
	t   *testing.T
	mu  sync.Mutex
	seq int

	groups, orgUnits, apps, webhooks, changes map[string]row
	assignments, claims                       map[string]map[string]row // by application id
	persons                                   []row

	products, targets, saml, oidc map[string]row
	targetSecrets                 map[string][]string // by target id, oldest first
	targetCounts                  map[string]row      // what a target still holds
	targetPatches                 []row
	oidcSecrets                   int

	holdWebhooks bool
	// changesDown answers every read of a change request with 503.
	changesDown  bool
	pendingBody  map[string]row // change request id -> held webhook body
	calls        []string
	deleteBodies []string
}

func newFakeAPI(t *testing.T) (*fakeAPI, string) {
	f := &fakeAPI{
		t: t, groups: map[string]row{}, orgUnits: map[string]row{}, apps: map[string]row{}, webhooks: map[string]row{},
		changes: map[string]row{}, assignments: map[string]map[string]row{}, claims: map[string]map[string]row{},
		pendingBody: map[string]row{},
		products:    map[string]row{}, targets: map[string]row{}, saml: map[string]row{}, oidc: map[string]row{},
		targetSecrets: map[string][]string{}, targetCounts: map[string]row{},
	}
	srv := httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(srv.Close)
	return f, srv.URL
}

func (f *fakeAPI) id() string {
	f.seq++
	return fmt.Sprintf("00000000-0000-4000-8000-%012d", f.seq)
}

func (f *fakeAPI) called(prefix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return n
}

func send(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if body != nil {
		_ = json.NewEncoder(w).Encode(body)
	}
}

func fail(w http.ResponseWriter, status int, kind, title string) {
	send(w, status, row{"type": "https://syntra.dev/problems/" + kind, "title": title, "status": status})
}

func orNil(body row, key string) any {
	if v, ok := body[key]; ok {
		return v
	}
	return nil
}

func (f *fakeAPI) page(w http.ResponseWriter, r *http.Request, key string, rows []row) {
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	size, _ := strconv.Atoi(r.URL.Query().Get("pageSize"))
	if page < 1 || size < 1 {
		fail(w, 400, "validation", "page and pageSize are needed")
		return
	}
	start, end := (page-1)*size, page*size
	if start > len(rows) {
		start = len(rows)
	}
	if end > len(rows) {
		end = len(rows)
	}
	send(w, 200, row{key: rows[start:end], "total": len(rows), "page": page, "pageSize": size})
}

func (f *fakeAPI) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer syntra_pat_test" {
		fail(w, 401, "unauthorized", "Token not accepted")
		return
	}
	path := strings.TrimPrefix(r.URL.Path, "/api/admin")
	f.calls = append(f.calls, r.Method+" "+path)
	body := row{}
	if r.Body != nil {
		raw := json.NewDecoder(r.Body)
		_ = raw.Decode(&body)
		if r.Method == http.MethodDelete {
			b, _ := json.Marshal(body)
			f.deleteBodies = append(f.deleteBodies, string(b))
		}
	}
	seg := strings.Split(strings.Trim(path, "/"), "/")
	at := func(i int) string {
		if i < len(seg) {
			return seg[i]
		}
		return ""
	}
	switch seg[0] {
	case "groups":
		f.serveGroups(w, r, at(1), at(2), body)
	case "org-units":
		f.serveOrgUnits(w, r, at(1), body)
	case "applications":
		f.serveApplications(w, r, at(1), at(2), at(3), body)
	case "webhooks":
		f.serveWebhooks(w, r, at(1), at(2), body)
	case "automate":
		if at(1) != "products" {
			fail(w, 404, "not-found", "No such route")
			return
		}
		f.serveProducts(w, r, at(2), body)
	case "targets":
		f.serveTargets(w, r, at(1), body)
	case "change-requests":
		if f.changesDown {
			fail(w, 503, "unavailable", "Service Unavailable")
			return
		}
		if c, ok := f.changes[at(1)]; ok {
			send(w, 200, c)
		} else {
			fail(w, 404, "not-found", "Change request not found")
		}
	case "persons":
		if at(1) != "" {
			for _, p := range f.persons {
				if p["id"] == at(1) {
					send(w, 200, p)
					return
				}
			}
			fail(w, 404, "not-found", "Person not found")
			return
		}
		q := strings.ToLower(r.URL.Query().Get("q"))
		var rows []row
		for _, p := range f.persons {
			hay := strings.ToLower(fmt.Sprint(p["givenName"], " ", p["familyName"], " ", p["businessEmail"], " ", p["externalId"]))
			if strings.Contains(hay, q) {
				rows = append(rows, p)
			}
		}
		f.page(w, r, "persons", rows)
	default:
		fail(w, 404, "not-found", "No such route")
	}
}

func (f *fakeAPI) serveGroups(w http.ResponseWriter, r *http.Request, id, sub string, body row) {
	nameTaken := func(name any, except string) bool {
		for gid, g := range f.groups {
			if gid != except && g["status"] == "active" && g["name"] == name {
				return true
			}
		}
		return false
	}
	switch {
	case id == "" && r.Method == http.MethodGet:
		q := strings.ToLower(r.URL.Query().Get("q"))
		var rows []row
		for i := 1; i <= f.seq; i++ {
			g, ok := f.groups[fmt.Sprintf("00000000-0000-4000-8000-%012d", i)]
			if !ok || (r.URL.Query().Get("status") != "" && g["status"] != r.URL.Query().Get("status")) {
				continue
			}
			if strings.Contains(strings.ToLower(fmt.Sprint(g["name"], " ", g["description"])), q) {
				rows = append(rows, g)
			}
		}
		f.page(w, r, "groups", rows)
	case id == "" && r.Method == http.MethodPost:
		if nameTaken(body["name"], "") {
			fail(w, 409, "name-taken", fmt.Sprintf("Group %q exists", body["name"]))
			return
		}
		g := row{"id": f.id(), "name": body["name"], "description": orNil(body, "description"), "status": "active", "sourceId": nil, "membershipRule": nil}
		f.groups[g["id"].(string)] = g
		send(w, 201, g)
	default:
		g, ok := f.groups[id]
		if !ok {
			fail(w, 404, "not-found", "Group not found")
			return
		}
		switch {
		case sub == "" && r.Method == http.MethodGet:
		case sub == "" && r.Method == http.MethodPatch:
			if name, ok := body["name"]; ok {
				if nameTaken(name, id) {
					fail(w, 409, "name-taken", fmt.Sprintf("Group %q exists", name))
					return
				}
				g["name"] = name
			}
			if d, ok := body["description"]; ok {
				g["description"] = d
			}
		case sub == "deactivate" && r.Method == http.MethodPost:
			if body["reason"] == nil || body["reason"] == "" {
				fail(w, 400, "validation", "reason is needed")
				return
			}
			g["status"] = "inactive"
		case sub == "rule" && r.Method == http.MethodPut:
			g["membershipRule"] = body["rule"]
			send(w, 200, row{"group": g, "added": 0, "removed": 0})
			return
		default:
			fail(w, 404, "not-found", "No such route")
			return
		}
		send(w, 200, g)
	}
}

func (f *fakeAPI) serveOrgUnits(w http.ResponseWriter, r *http.Request, id string, body row) {
	if id == "" && r.Method == http.MethodPost {
		o := row{"id": f.id(), "name": body["name"], "parentId": orNil(body, "parentId"), "status": "active"}
		f.orgUnits[o["id"].(string)] = o
		send(w, 201, o)
		return
	}
	o, ok := f.orgUnits[id]
	if !ok {
		fail(w, 404, "not-found", "Org unit not found")
		return
	}
	switch r.Method {
	case http.MethodPatch:
		for _, k := range []string{"name", "parentId"} {
			if v, ok := body[k]; ok {
				o[k] = v
			}
		}
	case http.MethodDelete:
		for _, other := range f.orgUnits {
			if other["parentId"] == id {
				fail(w, 409, "org-unit-not-empty", "Org unit has child units")
				return
			}
		}
		delete(f.orgUnits, id)
		send(w, 204, nil)
		return
	}
	send(w, 200, o)
}

func (f *fakeAPI) serveApplications(w http.ResponseWriter, r *http.Request, id, sub, subID string, body row) {
	if id == "" {
		if r.Method == http.MethodGet {
			list := []row{}
			for _, a := range f.apps {
				list = append(list, a)
			}
			send(w, 200, row{"applications": list})
			return
		}
		if body["type"] != "saml" && body["launchUrl"] == nil {
			fail(w, 400, "validation", "launchUrl is needed")
			return
		}
		a := row{
			"id": f.id(), "name": body["name"], "slug": body["slug"], "description": orNil(body, "description"),
			"iconUrl": orNil(body, "iconUrl"), "launchUrl": orNil(body, "launchUrl"), "type": body["type"],
			"category": orNil(body, "category"), "catalogKey": nil, "visibility": body["visibility"],
			"status": "active", "createdAt": "2026-12-05T10:00:00.000Z", "updatedAt": "2026-12-05T10:00:00.000Z",
		}
		f.apps[a["id"].(string)] = a
		send(w, 201, a)
		return
	}
	a, ok := f.apps[id]
	if !ok {
		fail(w, 404, "not-found", "Application not found")
		return
	}
	if sub == "saml" || sub == "oidc" {
		f.serveProtocol(w, r, a, sub, body)
		return
	}
	if sub == "assignments" || sub == "claims" {
		store := f.assignments
		if sub == "claims" {
			store = f.claims
		}
		if store[id] == nil {
			store[id] = map[string]row{}
		}
		switch {
		case subID == "" && r.Method == http.MethodPost && sub == "assignments":
			created := row{"id": f.id(), "applicationId": id, "subjectType": body["type"], "userId": nil, "groupId": nil, "orgUnitId": nil}
			created[map[string]string{"user": "userId", "group": "groupId", "orgUnit": "orgUnitId"}[body["type"].(string)]] = body["id"]
			store[id][created["id"].(string)] = created
			send(w, 201, created)
		case subID == "" && r.Method == http.MethodPost:
			for _, c := range store[id] {
				if c["protocol"] == body["protocol"] && c["claimName"] == body["claimName"] {
					fail(w, 409, "claim-taken", "Claim already mapped")
					return
				}
			}
			created := row{"id": f.id(), "nameFormat": "urn:oasis:names:tc:SAML:2.0:attrname-format:basic", "contractStrategy": "primary", "multiValued": false, "sourceField": nil, "literalValue": nil, "releaseScope": nil}
			for k, v := range body {
				created[k] = v
			}
			store[id][created["id"].(string)] = created
			send(w, 201, created)
		case r.Method == http.MethodGet:
			item, ok := store[id][subID]
			if !ok {
				fail(w, 404, "not-found", "Not found")
				return
			}
			if sub == "assignments" {
				withName := row{"name": "Sales"}
				for k, v := range item {
					withName[k] = v
				}
				item = withName
			}
			send(w, 200, item)
		case r.Method == http.MethodDelete:
			delete(store[id], subID)
			send(w, 204, nil)
		}
		return
	}
	switch r.Method {
	case http.MethodPut:
		for _, k := range []string{"name", "description", "iconUrl", "launchUrl", "type", "category", "visibility", "status"} {
			if v, ok := body[k]; ok {
				a[k] = v
			}
		}
		a["updatedAt"] = "2026-12-05T11:00:00.000Z"
	case http.MethodDelete:
		if body["confirm"] != a["name"] {
			fail(w, 400, "confirm-mismatch", "Type the name exactly as shown")
			return
		}
		delete(f.apps, id)
		delete(f.saml, id)
		delete(f.oidc, id)
		send(w, 200, row{"deleted": true})
		return
	}
	send(w, 200, a)
}

func (f *fakeAPI) serveWebhooks(w http.ResponseWriter, r *http.Request, id, sub string, body row) {
	hold := func(operation string, target any) bool {
		if !f.holdWebhooks {
			return false
		}
		if r.Header.Get("X-Syntra-Change-Reason") == "" {
			fail(w, 409, "change-approval-required", "A reason is needed")
			return true
		}
		cr := f.id()
		f.changes[cr] = row{"id": cr, "status": "pending", "operation": operation, "targetId": target, "objectId": nil, "summary": operation, "closedReason": nil}
		f.pendingBody[cr] = body
		w.Header().Set("Location", "/api/admin/change-requests/"+cr)
		send(w, 202, row{"status": "pending_approval", "changeRequestId": cr, "links": row{"self": "/api/admin/change-requests/" + cr}})
		return true
	}
	if id == "" {
		if r.Method == http.MethodGet {
			list := []row{}
			for _, e := range f.webhooks {
				list = append(list, e)
			}
			send(w, 200, row{"endpoints": list})
			return
		}
		for _, e := range f.webhooks {
			if e["name"] == body["name"] {
				fail(w, 409, "name-taken", "Name in use")
				return
			}
		}
		if hold("create", nil) {
			return
		}
		e := f.createWebhook(body)
		send(w, 201, row{"endpoint": e, "secret": "first"})
		return
	}
	e, ok := f.webhooks[id]
	if !ok {
		fail(w, 404, "not-found", "Webhook endpoint not found")
		return
	}
	switch {
	case sub == "secret":
		send(w, 200, row{"endpoint": e, "secret": fmt.Sprintf("rotated_%d", f.called2("POST /webhooks/"+id+"/secret"))})
		return
	case r.Method == http.MethodPut:
		if hold("update", id) {
			return
		}
		applyWebhook(e, body)
	case r.Method == http.MethodDelete:
		delete(f.webhooks, id)
		send(w, 204, nil)
		return
	}
	send(w, 200, e)
}

// called2 counts without taking the lock; the caller holds it.
func (f *fakeAPI) called2(call string) int {
	n := 0
	for _, c := range f.calls {
		if c == call {
			n++
		}
	}
	return n
}

func applyWebhook(e, body row) {
	for _, k := range []string{"name", "url", "enabled", "events"} {
		if v, ok := body[k]; ok {
			e[k] = v
		}
	}
}

func (f *fakeAPI) createWebhook(body row) row {
	e := row{"id": f.id(), "enabled": true, "events": []any{}, "pending": 0, "failing": 0, "lastFailureAt": nil}
	applyWebhook(e, body)
	f.webhooks[e["id"].(string)] = e
	return e
}

// decide closes every pending change request, as the approver would.
func (f *fakeAPI) decide(status string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for cr, c := range f.changes {
		if c["status"] != "pending" {
			continue
		}
		c["status"] = status
		if status != "applied" {
			continue
		}
		if c["operation"] == "create" {
			c["objectId"] = f.createWebhook(f.pendingBody[cr])["id"]
		} else {
			applyWebhook(f.webhooks[c["targetId"].(string)], f.pendingBody[cr])
			c["objectId"] = c["targetId"]
		}
	}
}
