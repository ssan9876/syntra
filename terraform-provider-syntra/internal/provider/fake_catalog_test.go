package provider

import (
	"fmt"
	"net/http"
)

// Products and target systems of the fake API, with the shapes of
// apps/api/src/routes/admin/automate.ts and targets.ts.

func (f *fakeAPI) serveProducts(w http.ResponseWriter, r *http.Request, id string, body row) {
	if id == "" && r.Method == http.MethodGet {
		list := []row{}
		for _, p := range f.products {
			list = append(list, p)
		}
		send(w, 200, row{"products": list})
		return
	}
	if r.Method == http.MethodGet {
		if p, ok := f.products[id]; ok {
			send(w, 200, p)
		} else {
			fail(w, 404, "not-found", "Not found")
		}
		return
	}
	// Create and update take the whole object.
	if _, ok := body["audienceCondition"]; !ok {
		fail(w, 400, "validation", "audienceCondition is needed")
		return
	}
	grants, _ := body["grants"].([]any)
	if len(grants) == 0 {
		fail(w, 400, "validation", "grants needs at least one")
		return
	}
	status := "draft"
	if s, ok := body["status"].(string); ok {
		status = s
	}
	if status != "retired" {
		for other, p := range f.products {
			if other != id && p["slug"] == body["slug"] && p["status"] != "retired" {
				fail(w, 409, "slug-taken", "Slug already in use")
				return
			}
		}
	}
	pid := id
	switch {
	case id == "" && r.Method == http.MethodPost:
		pid = f.id()
	case r.Method == http.MethodPut:
		if _, ok := f.products[id]; !ok {
			fail(w, 422, "not-found", "Cannot be saved")
			return
		}
	default:
		fail(w, 404, "not-found", "No such route")
		return
	}
	p := row{"id": pid, "status": status, "formSchema": []any{}}
	for _, k := range []string{"name", "slug", "kind", "workflowId", "durationMode"} {
		p[k] = body[k]
	}
	for _, k := range []string{"description", "category", "iconUrl", "requestInstructions", "audienceCondition", "defaultDurationMinutes", "maxDurationMinutes", "ownerPersonId", "ownerGroupId"} {
		p[k] = orNil(body, k)
	}
	if form, ok := body["formSchema"]; ok {
		p["formSchema"] = form
	}
	// Every write replaces the grants: their ids change.
	stored := []row{}
	for _, g := range grants {
		in := g.(map[string]any)
		grant := row{"id": f.id(), "productId": pid, "resourceType": in["resourceType"], "resourceId": in["resourceId"], "targetSystemId": orNil(in, "targetSystemId"), "optional": false}
		if o, ok := in["optional"].(bool); ok {
			grant["optional"] = o
		}
		stored = append(stored, grant)
	}
	p["grants"] = stored
	f.products[pid] = p
	if r.Method == http.MethodPost {
		send(w, 201, row{"id": pid})
		return
	}
	send(w, 204, nil)
}

var targetCreateKeys = []string{"name", "type", "config", "bindPassword", "pairedDirectorySourceId", "schedule", "autoApply", "autoConfirmRenames", "enabled", "enforcementMode"}

var targetLadderKeys = []string{"entitlementRevocationDelayDays", "disableGraceDays", "archiveAfterDays", "deleteAfterDays", "reenableWithoutConfirmationDays", "renameEnabled"}

var targetThresholdKeys = []string{
	"createAccountThresholdPercent", "disableAccountThresholdPercent", "archiveAccountThresholdPercent", "deleteAccountThresholdPercent",
	"revokeEntitlementThresholdPercent", "deactivateSyntraUserThresholdPercent", "perEntitlementThresholdPercent", "personPopulationDropPercent",
	"maxContainerCreatesPerRun",
}

// strict refuses a member the route does not take, as the API's schemas do.
func strict(w http.ResponseWriter, body row, allowed ...[]string) bool {
	for k := range body {
		ok := false
		for _, list := range allowed {
			for _, a := range list {
				ok = ok || a == k
			}
		}
		if !ok {
			fail(w, 400, "validation", "Unrecognized key: "+k)
			return false
		}
	}
	return true
}

// withDefaults is a connector configuration as the API stores it.
func withDefaults(config any) row {
	out := row{"pageSize": 200, "timeoutMs": 60000}
	if in, ok := config.(map[string]any); ok {
		for k, v := range in {
			out[k] = v
		}
	}
	return out
}

func (f *fakeAPI) serveTargets(w http.ResponseWriter, r *http.Request, id string, body row) {
	nameTaken := func(name any, except string) bool {
		for tid, t := range f.targets {
			if tid != except && t["name"] == name {
				fail(w, 409, "name-taken", "Name already in use")
				return true
			}
		}
		return false
	}
	if id == "" && r.Method == http.MethodGet {
		list := []row{}
		for _, t := range f.targets {
			list = append(list, t)
		}
		send(w, 200, row{"targets": list})
		return
	}
	if id == "" {
		if !strict(w, body, targetCreateKeys) {
			return
		}
		for _, k := range []string{"name", "type", "config", "bindPassword"} {
			if body[k] == nil {
				fail(w, 400, "validation", k+" is needed")
				return
			}
		}
		if nameTaken(body["name"], "") {
			return
		}
		t := row{
			"id": f.id(), "name": body["name"], "type": body["type"], "config": withDefaults(body["config"]),
			"pairedDirectorySourceId": orNil(body, "pairedDirectorySourceId"), "schedule": orNil(body, "schedule"),
			"autoApply": false, "autoConfirmRenames": false, "enabled": true, "enforcementMode": "additive",
			"mirrorOrgUnits": false, "orgUnitRootDn": nil, "syncPassword": false,
			"preHireDays": 14, "maxAttempts": 3,
			"entitlementRevocationDelayDays": 0, "disableGraceDays": 0, "archiveAfterDays": nil, "deleteAfterDays": nil,
			"reenableWithoutConfirmationDays": 30, "renameEnabled": true,
			"createAccountThresholdPercent": 20, "disableAccountThresholdPercent": 10, "archiveAccountThresholdPercent": 10,
			"deleteAccountThresholdPercent": 5, "revokeEntitlementThresholdPercent": 20, "deactivateSyntraUserThresholdPercent": 10,
			"perEntitlementThresholdPercent": 50, "personPopulationDropPercent": 10, "maxContainerCreatesPerRun": 25,
			"maintenanceWindowEnabled": false, "maintenanceWindowDays": []any{},
			"maintenanceWindowStartMinute": nil, "maintenanceWindowDurationMinutes": nil,
			"lastRunAt": nil, "consecutiveSkippedRuns": 0, "placesAccountsInContainers": body["type"] == "activeDirectory",
		}
		if body["type"] == "activeDirectory" || body["type"] == "entraId" {
			t["deleteAfterDays"] = 30
		}
		for _, k := range []string{"autoApply", "autoConfirmRenames", "enabled", "enforcementMode"} {
			if v, ok := body[k]; ok {
				t[k] = v
			}
		}
		tid := t["id"].(string)
		f.targets[tid] = t
		f.targetSecrets[tid] = []string{body["bindPassword"].(string)}
		send(w, 201, row{"id": tid})
		return
	}
	t, ok := f.targets[id]
	if !ok {
		fail(w, 404, "not-found", "Target not found")
		return
	}
	switch r.Method {
	case http.MethodGet:
		send(w, 200, t)
	case http.MethodPatch:
		f.targetPatches = append(f.targetPatches, body)
		if !strict(w, body, targetCreateKeys, []string{"ladder", "thresholds", "preHireDays", "maxAttempts", "maintenanceWindow", "mirrorOrgUnits", "orgUnitRootDn", "syncPassword"}) {
			return
		}
		ladder, _ := body["ladder"].(map[string]any)
		thresholds, _ := body["thresholds"].(map[string]any)
		if !strict(w, ladder, targetLadderKeys) || !strict(w, thresholds, targetThresholdKeys) {
			return
		}
		if name, ok := body["name"]; ok && nameTaken(name, id) {
			return
		}
		if body["mirrorOrgUnits"] == true && t["placesAccountsInContainers"] != true {
			fail(w, 422, "mirror-unsupported", "Cannot be saved")
			return
		}
		for k, v := range body {
			switch k {
			case "bindPassword":
				f.targetSecrets[id] = append(f.targetSecrets[id], v.(string))
			case "config":
				t["config"] = withDefaults(v)
			case "ladder", "thresholds":
				for field, value := range v.(map[string]any) {
					t[field] = value
				}
			case "maintenanceWindow":
				window := v.(map[string]any)
				if days, _ := window["days"].([]any); len(days) == 0 {
					fail(w, 400, "validation", "maintenanceWindow.days needs at least one")
					return
				}
				t["maintenanceWindowEnabled"] = window["enabled"]
				t["maintenanceWindowDays"] = window["days"]
				t["maintenanceWindowStartMinute"] = window["startMinute"]
				t["maintenanceWindowDurationMinutes"] = window["durationMinutes"]
			default:
				t[k] = v
			}
		}
		send(w, 204, nil)
	case http.MethodDelete:
		if r.URL.Query().Get("confirm") != "true" {
			counts := f.targetCounts[id]
			if counts == nil {
				counts = row{"accounts": 0, "rules": 0, "entitlements": 0}
			}
			send(w, 409, row{"type": "https://syntra.dev/problems/target-not-empty", "title": "Target still has accounts", "status": 409, "counts": counts})
			return
		}
		delete(f.targets, id)
		send(w, 204, nil)
	default:
		fail(w, 404, "not-found", fmt.Sprintf("No such route: %s", r.Method))
	}
}

func orDefault(body row, key string, def any) any {
	if v, ok := body[key]; ok && v != nil {
		return v
	}
	return def
}

// serveProtocol is PUT and GET /applications/{id}/saml and /oidc: one record
// per application, written whole, with no delete.
func (f *fakeAPI) serveProtocol(w http.ResponseWriter, r *http.Request, app row, sub string, body row) {
	id := app["id"].(string)
	store := f.saml
	if sub == "oidc" {
		store = f.oidc
	}
	existing, exists := store[id]
	switch r.Method {
	case http.MethodGet:
		if !exists {
			fail(w, 404, "not-found", "Not configured")
			return
		}
		send(w, 200, existing)
		return
	case http.MethodPut:
	default:
		fail(w, 404, "not-found", "No such route")
		return
	}
	if app["type"] != sub {
		fail(w, 409, "wrong-application-type", "That application is not of this type")
		return
	}
	recordID := f.id()
	if exists {
		recordID = existing["id"].(string)
	}
	if sub == "saml" {
		urls, _ := body["acsUrls"].([]any)
		certs, _ := orDefault(body, "spCertificates", []any{}).([]any)
		signed := orDefault(body, "wantAuthnRequestsSigned", true)
		if body["spEntityId"] == nil || len(urls) == 0 || (signed == true && len(certs) == 0) {
			fail(w, 400, "validation", "Request is not valid")
			return
		}
		for other, c := range f.saml {
			if other != id && c["spEntityId"] == body["spEntityId"] {
				fail(w, 409, "saml-entity-id-taken", "Entity ID already registered")
				return
			}
		}
		store[id] = row{
			"id": recordID, "applicationId": id, "spEntityId": body["spEntityId"], "acsUrls": urls,
			"defaultAcsUrl": orNil(body, "defaultAcsUrl"), "acsBinding": "HTTP-POST",
			"nameIdFormat": orDefault(body, "nameIdFormat", "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"),
			"nameIdClaim":  orNil(body, "nameIdClaim"), "spCertificates": certs, "wantAuthnRequestsSigned": signed,
			"encryptAssertions": orDefault(body, "encryptAssertions", false), "signResponse": orDefault(body, "signResponse", false),
			"encryptionCertificate": orNil(body, "encryptionCertificate"), "sloUrl": orNil(body, "sloUrl"),
			"sloBinding": orDefault(body, "sloBinding", "HTTP-POST"), "allowIdpInitiated": orDefault(body, "allowIdpInitiated", false),
			"wsFedEnabled": orDefault(body, "wsFedEnabled", false), "assertionLifetimeMs": orDefault(body, "assertionLifetimeMs", 300000),
		}
		send(w, 200, store[id])
		return
	}
	if body["clientId"] == nil {
		fail(w, 400, "validation", "clientId is needed")
		return
	}
	record := row{
		"id": recordID, "applicationId": id, "clientId": body["clientId"],
		"redirectUris": orDefault(body, "redirectUris", []any{}), "postLogoutRedirectUris": orDefault(body, "postLogoutRedirectUris", []any{}),
		"backchannelLogoutUri": orNil(body, "backchannelLogoutUri"), "backchannelLogoutSessionRequired": orDefault(body, "backchannelLogoutSessionRequired", false),
		"grantTypes": orDefault(body, "grantTypes", []any{"authorization_code", "refresh_token"}), "clientCredentialsEnabled": orDefault(body, "clientCredentialsEnabled", false),
		"scopes": orDefault(body, "scopes", []any{"openid", "profile", "email"}), "requirePkce": true,
		"tokenEndpointAuthMethod": orDefault(body, "tokenEndpointAuthMethod", "client_secret_basic"), "idTokenSignedResponseAlg": "RS256",
		"accessTokenTtlSeconds": orDefault(body, "accessTokenTtlSeconds", 3600), "refreshTokenTtlSeconds": orDefault(body, "refreshTokenTtlSeconds", 1209600),
	}
	store[id] = record
	// The secret is in this answer and in no read.
	answer := row{"clientSecret": nil}
	for k, v := range record {
		answer[k] = v
	}
	if !exists || body["rotateSecret"] == true {
		f.oidcSecrets++
		answer["clientSecret"] = fmt.Sprintf("issued_%d", f.oidcSecrets)
	}
	send(w, 200, answer)
}
