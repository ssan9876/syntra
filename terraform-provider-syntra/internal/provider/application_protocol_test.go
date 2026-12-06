package provider

import (
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

const application = "syntra_application"

func TestApplicationSAMLSettings(t *testing.T) {
	api, h := setup(t, nil)
	saml := func(values attrs) tftypes.Value { return h.nested(application, "saml", values) }

	settings := attrs{"sp_entity_id": str("https://crm.example/sp"), "acs_urls": strSet("https://crm.example/acs"), "want_authn_requests_signed": boolean(false)}
	config := attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml"), "saml": saml(settings)}
	state := h.mustApply(application, tftypes.Value{}, config)
	id := h.fields(state)["id"].(string)
	stored := api.saml[id]
	if stored == nil || stored["spEntityId"] != "https://crm.example/sp" || stored["wantAuthnRequestsSigned"] != false || stored["assertionLifetimeMs"] != float64(300000) {
		t.Fatalf("stored SAML settings: %v", stored)
	}
	got := h.inner(state, "saml")
	want(t, got, "name_id_format", "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress")
	want(t, got, "slo_binding", "HTTP-POST")
	want(t, got, "assertion_lifetime_ms", float64(300000))
	want(t, got, "sp_certificates", []string{})
	h.noChanges(application, h.read(application, state), config)

	// A change to the application alone does not write the settings again.
	config["name"] = str("CRM 2")
	state = h.mustApply(application, state, config)
	if api.called("PUT /applications/"+id+"/saml") != 1 {
		t.Fatalf("%d SAML writes", api.called("PUT /applications/"+id+"/saml"))
	}

	// A changed setting is written whole.
	settings["slo_url"] = str("https://crm.example/slo")
	config["saml"] = saml(settings)
	state = h.mustApply(application, state, config)
	if api.saml[id]["sloUrl"] != "https://crm.example/slo" || api.saml[id]["spEntityId"] != "https://crm.example/sp" {
		t.Fatalf("stored after update: %v", api.saml[id])
	}
	h.noChanges(application, h.read(application, state), config)

	// A change made elsewhere shows in the plan.
	api.saml[id]["allowIdpInitiated"] = true
	drifted := h.read(application, state)
	want(t, h.inner(drifted, "saml"), "allow_idp_initiated", true)
	if p, _ := h.plan(application, drifted, config); p.state.Equal(drifted) {
		t.Fatal("a changed setting plans no change")
	}
	state = h.mustApply(application, drifted, config)
	if api.saml[id]["allowIdpInitiated"] != false {
		t.Fatal("the setting was not put back")
	}

	// An entity ID another application has is refused, naming the request.
	other := attrs{"name": str("HR"), "slug": str("hr"), "type": str("saml"), "saml": saml(settings)}
	if _, msg := h.apply(application, tftypes.Value{}, other); !strings.Contains(msg, "SAML settings not written") || !strings.Contains(msg, "/saml failed: 409") {
		t.Fatalf("entity ID in use: %q", msg)
	}

	// The API cannot remove the settings: removing them replaces the application.
	p, _ := h.plan(application, state, attrs{"name": str("CRM 2"), "slug": str("crm"), "type": str("saml")})
	if len(p.replaces) != 1 || !strings.Contains(p.replaces[0], "saml") {
		t.Fatalf("removing saml replaces %v", p.replaces)
	}

	// Destroyed with the application.
	h.mustApply(application, state, nil)
	if len(api.saml) != 0 {
		t.Fatal("SAML settings outlived the application")
	}
}

func TestApplicationSettingsLeftOutAreNotManaged(t *testing.T) {
	api, h := setup(t, nil)
	config := attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml")}
	state := h.mustApply(application, tftypes.Value{}, config)
	id := h.fields(state)["id"].(string)

	// Configured in the console: not read, no change planned.
	api.saml[id] = row{"id": "s1", "applicationId": id, "spEntityId": "https://crm.example/sp", "acsUrls": []any{"https://crm.example/acs"}}
	state = h.read(application, state)
	if got := h.inner(state, "saml"); len(got) != 0 {
		t.Fatalf("unmanaged settings were read: %v", got)
	}
	h.noChanges(application, state, config)
	if api.called("GET /applications/"+id+"/saml") != 0 {
		t.Fatal("unmanaged settings were fetched")
	}

	// Imported, then stated: the settings are written and managed from there.
	imported, msg := h.importState(application, "crm")
	if msg != "" || !imported.Equal(state) {
		t.Fatalf("import: %s", msg)
	}
	config["saml"] = h.nested(application, "saml", attrs{"sp_entity_id": str("https://crm.example/sp"), "acs_urls": strSet("https://crm.example/acs"), "want_authn_requests_signed": boolean(false)})
	state = h.mustApply(application, imported, config)
	h.noChanges(application, h.read(application, state), config)
	if api.called("GET /applications/"+id+"/saml") != 1 {
		t.Fatal("managed settings were not fetched")
	}
}

func TestApplicationOIDCSettingsAndSecret(t *testing.T) {
	api, h := setup(t, nil)
	oidc := func(values attrs) tftypes.Value { return h.nested(application, "oidc", values) }
	secretKnown := func(p planned) bool {
		var top, inner attrs
		_ = p.state.As(&top)
		_ = top["oidc"].As(&inner)
		return inner["client_secret"].IsKnown()
	}

	settings := attrs{"client_id": str("crm"), "redirect_uris": strSet("https://crm.example/callback")}
	config := attrs{"name": str("CRM"), "slug": str("crm"), "type": str("oidc"), "launch_url": str("https://crm.example"), "oidc": oidc(settings)}
	if p, _ := h.plan(application, tftypes.Value{}, config); secretKnown(p) {
		t.Fatal("the plan of a new client knows its secret")
	}
	state := h.mustApply(application, tftypes.Value{}, config)
	id := h.fields(state)["id"].(string)
	got := h.inner(state, "oidc")
	want(t, got, "client_secret", "issued_1")
	want(t, got, "token_endpoint_auth_method", "client_secret_basic")
	want(t, got, "access_token_ttl_seconds", float64(3600))
	if len(got["scopes"].([]string)) != 3 || len(got["grant_types"].([]string)) != 2 {
		t.Fatalf("defaults: %v", got)
	}
	h.noChanges(application, h.read(application, state), config)

	// A change to the application alone does not write the client.
	config["name"] = str("CRM 2")
	state = h.mustApply(application, state, config)
	if api.called("PUT /applications/"+id+"/oidc") != 1 {
		t.Fatalf("%d client writes", api.called("PUT /applications/"+id+"/oidc"))
	}

	// Another setting keeps the secret and rotates nothing.
	settings["scopes"] = strSet("openid", "email")
	config["oidc"] = oidc(settings)
	if p, _ := h.plan(application, state, config); !secretKnown(p) {
		t.Fatal("the plan forgets the secret without a version change")
	}
	state = h.mustApply(application, state, config)
	want(t, h.inner(state, "oidc"), "client_secret", "issued_1")
	if api.oidcSecrets != 1 || len(api.oidc[id]["scopes"].([]any)) != 2 {
		t.Fatalf("%d secrets, scopes %v", api.oidcSecrets, api.oidc[id]["scopes"])
	}

	// A new version plans an unknown secret and stores the new one.
	settings["client_secret_version"] = number(2)
	config["oidc"] = oidc(settings)
	if p, _ := h.plan(application, state, config); secretKnown(p) {
		t.Fatal("the plan shows the old secret for a rotation")
	}
	state = h.mustApply(application, state, config)
	want(t, h.inner(state, "oidc"), "client_secret", "issued_2")
	h.noChanges(application, h.read(application, state), config)

	// Imported: the client is there already, so there is no secret to store.
	imported, msg := h.importState(application, "crm")
	if msg != "" {
		t.Fatal(msg)
	}
	if got := h.inner(imported, "oidc"); len(got) != 0 {
		t.Fatalf("settings read on import: %v", got)
	}
	state = h.mustApply(application, imported, config)
	got = h.inner(state, "oidc")
	want(t, got, "client_secret", nil)
	want(t, got, "client_id", "crm")
	if api.oidcSecrets != 2 {
		t.Fatal("adopting a client rotated its secret")
	}
	h.noChanges(application, h.read(application, state), config)

	p, _ := h.plan(application, state, attrs{"name": str("CRM 2"), "slug": str("crm"), "type": str("oidc"), "launch_url": str("https://crm.example")})
	if len(p.replaces) != 1 || !strings.Contains(p.replaces[0], "oidc") {
		t.Fatalf("removing oidc replaces %v", p.replaces)
	}
	h.mustApply(application, state, nil)
	if len(api.oidc) != 0 {
		t.Fatal("the client outlived the application")
	}
}

func TestApplicationSettingsNeedTheirType(t *testing.T) {
	_, h := setup(t, nil)
	typ, _ := h.typeOf(application)
	validate := func(config attrs) string {
		resp, err := h.srv.ValidateResourceConfig(t.Context(), &tfprotov6.ValidateResourceConfigRequest{
			TypeName: application, Config: h.dynamic(typ, object(typ, config)),
		})
		if err != nil {
			t.Fatal(err)
		}
		return errorsIn(resp.Diagnostics)
	}
	saml := h.nested(application, "saml", attrs{"sp_entity_id": str("https://crm.example/sp"), "acs_urls": strSet("https://crm.example/acs")})
	oidc := h.nested(application, "oidc", attrs{"client_id": str("crm")})
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm"), "launch_url": str("https://crm.example"), "saml": saml}); !strings.Contains(msg, "saml is set and type is bookmark. Set type to saml.") {
		t.Fatalf("saml on a bookmark: %q", msg)
	}
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml"), "oidc": oidc}); !strings.Contains(msg, "oidc is set and type is saml. Set type to oidc.") {
		t.Fatalf("oidc on a SAML application: %q", msg)
	}
	if msg := validate(attrs{"name": str("CRM"), "slug": str("crm"), "type": str("saml"), "saml": saml}); msg != "" {
		t.Fatalf("saml on a SAML application: %q", msg)
	}
}
