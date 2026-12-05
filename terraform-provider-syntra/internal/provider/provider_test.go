package provider

import (
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

func setup(t *testing.T, providerConfig attrs) (*fakeAPI, *harness) {
	t.Helper()
	pollInterval = time.Millisecond
	api, url := newFakeAPI(t)
	return api, newHarness(t, url, providerConfig)
}

func want(t *testing.T, got map[string]any, key string, value any) {
	t.Helper()
	if !reflect.DeepEqual(got[key], value) {
		t.Fatalf("%s = %#v, want %#v", key, got[key], value)
	}
}

func TestEveryResourceAndDataSourceIsServed(t *testing.T) {
	_, h := setup(t, nil)
	for _, name := range []string{
		"syntra_group", "syntra_group_membership_rule", "syntra_org_unit", "syntra_application",
		"syntra_application_assignment", "syntra_application_claim_mapping", "syntra_webhook_endpoint",
	} {
		if _, ok := h.schemas[name]; !ok {
			t.Errorf("resource %s is missing", name)
		}
	}
	for _, name := range []string{"syntra_group", "syntra_person"} {
		if _, ok := h.data[name]; !ok {
			t.Errorf("data source %s is missing", name)
		}
	}
}

func TestGroupLifecycle(t *testing.T) {
	api, h := setup(t, nil)
	const name = "syntra_group"

	config := attrs{"name": str("Sales"), "description": str("Field sales")}
	state := h.mustApply(name, tftypes.Value{}, config)
	got := h.fields(state)
	want(t, got, "status", "active")
	want(t, got, "description", "Field sales")
	h.noChanges(name, h.read(name, state), config)

	// Rename, and clear the description.
	config = attrs{"name": str("Sales EMEA")}
	state = h.mustApply(name, state, config)
	got = h.fields(state)
	want(t, got, "name", "Sales EMEA")
	want(t, got, "description", nil)
	h.noChanges(name, h.read(name, state), config)

	// Import by name finds the same group.
	imported, msg := h.importState(name, "Sales EMEA")
	if msg != "" || !imported.Equal(state) {
		t.Fatalf("import by name: %s %s", msg, imported)
	}
	if _, msg := h.importState(name, "Nobody"); !strings.Contains(msg, `No active group is named "Nobody"`) {
		t.Fatalf("import of a missing name: %q", msg)
	}

	// A name in use is refused, naming the request.
	if _, msg := h.apply(name, tftypes.Value{}, attrs{"name": str("Sales EMEA")}); !strings.Contains(msg, "POST /groups failed: 409") {
		t.Fatalf("duplicate name: %q", msg)
	}

	// Destroy deactivates; the group then reads as gone and the name is free.
	id := got["id"].(string)
	h.mustApply(name, state, nil)
	if api.groups[id]["status"] != "inactive" {
		t.Fatalf("group is %v after destroy", api.groups[id]["status"])
	}
	if !h.read(name, state).IsNull() {
		t.Fatal("a deactivated group still reads as present")
	}
	h.mustApply(name, tftypes.Value{}, attrs{"name": str("Sales EMEA")})
}

func TestGroupMembershipRuleIsComparedAsJSON(t *testing.T) {
	api, h := setup(t, nil)
	group := h.fields(h.mustApply("syntra_group", tftypes.Value{}, attrs{"name": str("Sales")}))
	groupID := group["id"].(string)
	const name = "syntra_group_membership_rule"

	// Written with spaces and one key order; the API answers compact, in another.
	config := attrs{"group_id": str(groupID), "rule": str(`{ "all": [ { "field": "department", "equals": "Sales" } ] }`)}
	state := h.mustApply(name, tftypes.Value{}, config)
	if api.groups[groupID]["membershipRule"] == nil {
		t.Fatal("rule was not written")
	}
	h.noChanges(name, h.read(name, state), config)

	imported, msg := h.importState(name, groupID)
	if msg != "" {
		t.Fatal(msg)
	}
	h.noChanges(name, imported, config)

	h.mustApply(name, state, nil)
	if api.groups[groupID]["membershipRule"] != nil {
		t.Fatal("rule is still set after destroy")
	}
	if !h.read(name, state).IsNull() {
		t.Fatal("a removed rule still reads as present")
	}
}

func TestOrgUnitLifecycle(t *testing.T) {
	_, h := setup(t, nil)
	const name = "syntra_org_unit"
	parent := h.mustApply(name, tftypes.Value{}, attrs{"name": str("Europe")})
	parentID := h.fields(parent)["id"].(string)

	config := attrs{"name": str("Netherlands"), "parent_id": str(parentID)}
	child := h.mustApply(name, tftypes.Value{}, config)
	h.noChanges(name, h.read(name, child), config)

	// A unit with children is refused; the message names the request.
	if _, msg := h.apply(name, parent, nil); !strings.Contains(msg, "DELETE /org-units/"+parentID+" failed: 409") {
		t.Fatalf("delete of a parent: %q", msg)
	}
	// Moved to the top level.
	child = h.mustApply(name, child, attrs{"name": str("Netherlands")})
	want(t, h.fields(child), "parent_id", nil)
	h.mustApply(name, parent, nil)
	if !h.read(name, parent).IsNull() {
		t.Fatal("a deleted org unit still reads as present")
	}
}

func TestApplicationLifecycle(t *testing.T) {
	api, h := setup(t, nil)
	const name = "syntra_application"

	if _, msg := h.plan(name, tftypes.Value{}, attrs{"name": str("CRM"), "slug": str("crm")}); msg != "" {
		// ValidateConfig is a separate call in the protocol; planning alone passes.
		t.Fatalf("plan: %s", msg)
	}

	// Created inactive: the API takes status only on update.
	config := attrs{"name": str("CRM"), "slug": str("crm"), "launch_url": str("https://crm.example"), "status": str("inactive")}
	state := h.mustApply(name, tftypes.Value{}, config)
	got := h.fields(state)
	want(t, got, "type", "bookmark")
	want(t, got, "visibility", "assigned")
	want(t, got, "status", "inactive")
	if api.called("PUT /applications/") != 1 {
		t.Fatalf("status was set with %d writes", api.called("PUT /applications/"))
	}
	h.noChanges(name, h.read(name, state), config)

	// Import by slug.
	imported, msg := h.importState(name, "crm")
	if msg != "" || !imported.Equal(state) {
		t.Fatalf("import by slug: %s", msg)
	}

	// A new slug replaces; removing the launch URL replaces.
	p, _ := h.plan(name, state, attrs{"name": str("CRM"), "slug": str("crm2"), "launch_url": str("https://crm.example")})
	if len(p.replaces) != 1 || !strings.Contains(p.replaces[0], "slug") {
		t.Fatalf("slug change replaces %v", p.replaces)
	}
	p, _ = h.plan(name, state, attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml")})
	if len(p.replaces) != 1 || !strings.Contains(p.replaces[0], "launch_url") {
		t.Fatalf("clearing launch_url replaces %v", p.replaces)
	}

	// Renamed, then destroyed with the current name typed back.
	state = h.mustApply(name, state, attrs{"name": str("CRM 2"), "slug": str("crm"), "launch_url": str("https://crm.example")})
	want(t, h.fields(state), "status", "active")
	h.mustApply(name, state, nil)
	if len(api.apps) != 0 || api.deleteBodies[len(api.deleteBodies)-1] != `{"confirm":"CRM 2"}` {
		t.Fatalf("delete sent %v", api.deleteBodies)
	}
}

func TestApplicationAssignmentAndClaimMapping(t *testing.T) {
	_, h := setup(t, nil)
	app := h.fields(h.mustApply("syntra_application", tftypes.Value{}, attrs{"name": str("CRM"), "slug": str("crm"), "launch_url": str("https://crm.example")}))
	group := h.fields(h.mustApply("syntra_group", tftypes.Value{}, attrs{"name": str("Sales")}))
	appID, groupID := app["id"].(string), group["id"].(string)

	const assignment = "syntra_application_assignment"
	config := attrs{"application_id": str(appID), "subject_type": str("group"), "subject_id": str(groupID)}
	state := h.mustApply(assignment, tftypes.Value{}, config)
	got := h.fields(state)
	want(t, got, "subject_id", groupID)
	want(t, got, "subject_name", "Sales")
	h.noChanges(assignment, h.read(assignment, state), config)
	imported, msg := h.importState(assignment, appID+"/"+got["id"].(string))
	if msg != "" || !imported.Equal(state) {
		t.Fatalf("import: %s", msg)
	}
	if _, msg := h.importState(assignment, "just-one-part"); !strings.Contains(msg, "<application_id>/<id>") {
		t.Fatalf("bad import id: %q", msg)
	}
	h.mustApply(assignment, state, nil)
	if !h.read(assignment, state).IsNull() {
		t.Fatal("a removed assignment still reads as present")
	}

	const claim = "syntra_application_claim_mapping"
	config = attrs{"application_id": str(appID), "protocol": str("saml"), "claim_name": str("department"), "source_kind": str("person"), "source_field": str("department")}
	state = h.mustApply(claim, tftypes.Value{}, config)
	got = h.fields(state)
	// Defaults the API filled in.
	want(t, got, "contract_strategy", "primary")
	want(t, got, "multi_valued", false)
	h.noChanges(claim, h.read(claim, state), config)
	imported, msg = h.importState(claim, appID+"/"+got["id"].(string))
	if msg != "" || !imported.Equal(state) {
		t.Fatalf("import: %s", msg)
	}
	// Any change replaces.
	config["source_field"] = str("costCentre")
	if p, _ := h.plan(claim, state, config); len(p.replaces) == 0 {
		t.Fatal("a changed claim mapping is not replaced")
	}
	if _, msg := h.apply(claim, tftypes.Value{}, attrs{"application_id": str(appID), "protocol": str("saml"), "claim_name": str("department"), "source_kind": str("literal")}); !strings.Contains(msg, "409") {
		t.Fatalf("duplicate claim: %q", msg)
	}
}

func TestWebhookEndpointSecretIsKeptAndRotatedByVersion(t *testing.T) {
	api, h := setup(t, nil)
	const name = "syntra_webhook_endpoint"

	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook"), "events": strSet("user.created", "user.deleted")}
	state := h.mustApply(name, tftypes.Value{}, config)
	got := h.fields(state)
	want(t, got, "secret", "whsec_first")
	want(t, got, "enabled", true)
	h.noChanges(name, h.read(name, state), config)

	// Another change keeps the secret and rotates nothing.
	config["url"] = str("https://siem.example/v2")
	state = h.mustApply(name, state, config)
	want(t, h.fields(state), "secret", "whsec_first")
	if api.called("POST /webhooks/"+got["id"].(string)+"/secret") != 0 {
		t.Fatal("the secret was rotated without a version change")
	}

	// A new version plans an unknown secret and stores the rotated one.
	config["secret_version"] = number(2)
	p, _ := h.plan(name, state, config)
	var planned attrs
	_ = p.state.As(&planned)
	if planned["secret"].IsKnown() {
		t.Fatal("the plan shows the old secret for a rotation")
	}
	state = h.mustApply(name, state, config)
	want(t, h.fields(state), "secret", "whsec_rotated_1")
	h.noChanges(name, h.read(name, state), config)

	// Imported by name: no secret to read.
	imported, msg := h.importState(name, "siem")
	if msg != "" {
		t.Fatal(msg)
	}
	want(t, h.fields(imported), "secret", nil)
	want(t, h.fields(imported), "url", "https://siem.example/v2")
}

func TestWebhookEndpointHeldForApproval(t *testing.T) {
	const name = "syntra_webhook_endpoint"
	config := attrs{"name": str("siem"), "url": str("https://siem.example/hook")}

	// Without a reason the apply says what to set.
	api, h := setup(t, nil)
	api.holdWebhooks = true
	if _, msg := h.apply(name, tftypes.Value{}, config); !strings.Contains(msg, "Set change_reason on the provider") {
		t.Fatalf("no reason: %q", msg)
	}

	api, h = setup(t, attrs{"change_reason": str("Ticket 42"), "approval_timeout": str("5s")})
	api.holdWebhooks = true
	// Decides the next held change once the provider has started polling it.
	approve := func(status string) {
		before := api.called("GET /change-requests/")
		go func() {
			for api.called("GET /change-requests/") == before {
				time.Sleep(time.Millisecond)
			}
			api.decide(status)
		}()
	}

	// Rejected: the apply fails, naming the change request.
	approve("rejected")
	if _, msg := h.apply(name, tftypes.Value{}, config); !strings.Contains(msg, "was rejected") {
		t.Fatalf("rejected: %q", msg)
	}

	// Approved: the endpoint is in state, without its secret.
	approve("applied")
	state := h.mustApply(name, tftypes.Value{}, config)
	got := h.fields(state)
	want(t, got, "secret", nil)
	want(t, got, "name", "siem")
	h.noChanges(name, h.read(name, state), config)

	// A held update is followed too.
	config["enabled"] = boolean(false)
	approve("applied")
	state = h.mustApply(name, state, config)
	want(t, h.fields(state), "enabled", false)
}

func TestWebhookEndpointApprovalTimeout(t *testing.T) {
	api, h := setup(t, attrs{"change_reason": str("Ticket 42"), "approval_timeout": str("20ms")})
	api.holdWebhooks = true
	_, msg := h.apply("syntra_webhook_endpoint", tftypes.Value{}, attrs{"name": str("siem"), "url": str("https://siem.example/hook")})
	if !strings.Contains(msg, "is waiting for approval") || !strings.Contains(msg, "/api/admin/change-requests/") || !strings.Contains(msg, "import the endpoint by name") {
		t.Fatalf("timeout: %q", msg)
	}
}

func TestDataSources(t *testing.T) {
	api, h := setup(t, nil)
	sales := h.fields(h.mustApply("syntra_group", tftypes.Value{}, attrs{"name": str("Sales")}))
	h.mustApply("syntra_group", tftypes.Value{}, attrs{"name": str("Sales EMEA")})

	// The search matches both; only the exact name is kept.
	got, msg := h.readData("syntra_group", attrs{"name": str("Sales")})
	if msg != "" {
		t.Fatal(msg)
	}
	want(t, got, "id", sales["id"])
	got, _ = h.readData("syntra_group", attrs{"id": str(sales["id"].(string))})
	want(t, got, "name", "Sales")
	if _, msg := h.readData("syntra_group", attrs{"name": str("Sal")}); !strings.Contains(msg, `No active group is named "Sal"`) {
		t.Fatalf("partial name: %q", msg)
	}
	if _, msg := h.readData("syntra_group", attrs{}); !strings.Contains(msg, "exactly one of id and name") {
		t.Fatalf("no lookup: %q", msg)
	}

	api.persons = []row{
		{"id": "p1", "givenName": "Jane", "familyName": "Doe", "businessEmail": "Jane.Doe@acme.test", "externalId": "E100", "status": "active"},
		{"id": "p2", "givenName": "Jan", "familyName": "Doe", "businessEmail": "jan.doe@acme.test", "externalId": "E1000", "status": "active"},
		{"id": "p3", "givenName": "Twin", "familyName": "One", "businessEmail": "twin@acme.test", "externalId": "T1", "status": "active"},
		{"id": "p4", "givenName": "Twin", "familyName": "Two", "businessEmail": "twin@acme.test", "externalId": "T2", "status": "active"},
	}
	got, msg = h.readData("syntra_person", attrs{"business_email": str("jane.doe@acme.test")})
	if msg != "" {
		t.Fatal(msg)
	}
	want(t, got, "id", "p1")
	want(t, got, "given_name", "Jane")
	// E100 is contained in E1000; only the exact id is kept.
	got, _ = h.readData("syntra_person", attrs{"external_id": str("E100")})
	want(t, got, "id", "p1")
	got, _ = h.readData("syntra_person", attrs{"id": str("p2")})
	want(t, got, "external_id", "E1000")
	if _, msg := h.readData("syntra_person", attrs{"business_email": str("twin@acme.test")}); !strings.Contains(msg, "More than one person") {
		t.Fatalf("two matches: %q", msg)
	}
	if _, msg := h.readData("syntra_person", attrs{"external_id": str("nope")}); !strings.Contains(msg, `No person has the external_id "nope"`) {
		t.Fatalf("no match: %q", msg)
	}
}

func TestApplicationNeedsALaunchURLUnlessSAML(t *testing.T) {
	_, h := setup(t, nil)
	typ, _ := h.typeOf("syntra_application")
	validate := func(config attrs) string {
		resp, err := h.srv.ValidateResourceConfig(t.Context(), &tfprotov6.ValidateResourceConfigRequest{
			TypeName: "syntra_application", Config: h.dynamic(typ, object(typ, config)),
		})
		if err != nil {
			t.Fatal(err)
		}
		return errorsIn(resp.Diagnostics)
	}
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm")}); !strings.Contains(msg, "launch_url is required unless type is saml") {
		t.Fatalf("bookmark without a launch URL: %q", msg)
	}
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml")}); msg != "" {
		t.Fatalf("saml without a launch URL: %q", msg)
	}
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm"), "type": str("ldap"), "launch_url": str("https://x.example")}); msg == "" {
		t.Fatal("an unknown type passed")
	}
}

func TestProviderNeedsAnEndpointAndAToken(t *testing.T) {
	t.Setenv("SYNTRA_ENDPOINT", "")
	t.Setenv("SYNTRA_TOKEN", "")
	srv := providerserver.NewProtocol6(New("test")())()
	got, _ := srv.GetProviderSchema(t.Context(), &tfprotov6.GetProviderSchemaRequest{})
	typ := got.Provider.ValueType().(tftypes.Object)
	configure := func(config attrs) string {
		dv, _ := tfprotov6.NewDynamicValue(typ, object(typ, config))
		resp, err := srv.ConfigureProvider(t.Context(), &tfprotov6.ConfigureProviderRequest{Config: &dv})
		if err != nil {
			t.Fatal(err)
		}
		return errorsIn(resp.Diagnostics)
	}
	if msg := configure(attrs{}); !strings.Contains(msg, "Set endpoint or SYNTRA_ENDPOINT") || !strings.Contains(msg, "Set token or SYNTRA_TOKEN") {
		t.Fatalf("nothing set: %q", msg)
	}
	if msg := configure(attrs{"endpoint": str("acme.example"), "token": str("t")}); !strings.Contains(msg, "must be an http or https URL") {
		t.Fatalf("bad endpoint: %q", msg)
	}
	if msg := configure(attrs{"endpoint": str("https://acme.example"), "token": str("t"), "approval_timeout": str("soon")}); !strings.Contains(msg, "Use a duration such as 10m") {
		t.Fatalf("bad timeout: %q", msg)
	}
	t.Setenv("SYNTRA_ENDPOINT", "https://acme.example")
	t.Setenv("SYNTRA_TOKEN", "syntra_pat_env")
	if msg := configure(attrs{}); msg != "" {
		t.Fatalf("from the environment: %q", msg)
	}
}
