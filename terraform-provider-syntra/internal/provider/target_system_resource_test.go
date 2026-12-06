package provider

import (
	"reflect"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

const target = "syntra_target_system"

func lastPatch(t *testing.T, api *fakeAPI) row {
	t.Helper()
	if len(api.targetPatches) == 0 {
		t.Fatal("no PATCH was sent")
	}
	return api.targetPatches[len(api.targetPatches)-1]
}

func TestTargetSystemLifecycle(t *testing.T) {
	api, h := setup(t, nil)

	config := attrs{
		"name": str("HR SCIM"), "type": str("scim2"), "bind_password": str("first"),
		"config":   str(`{ "baseUrl": "https://scim.example" }`),
		"schedule": str("0 2 * * *"), "auto_apply": boolean(true),
		// Settings create does not take.
		"archive_after_days": number(90), "create_account_threshold_percent": number(25), "max_attempts": number(5),
		"maintenance_window": h.nested(target, "maintenance_window", attrs{
			"enabled": boolean(true), "days": numSet(1, 3), "start_minute": number(120), "duration_minutes": number(60),
		}),
	}
	state := h.mustApply(target, tftypes.Value{}, config)
	got := h.fields(state)
	id := got["id"].(string)
	stored := api.targets[id]
	if stored["schedule"] != "0 2 * * *" || stored["autoApply"] != true || stored["archiveAfterDays"] != float64(90) ||
		stored["createAccountThresholdPercent"] != float64(25) || stored["maxAttempts"] != float64(5) || stored["maintenanceWindowEnabled"] != true {
		t.Fatalf("stored after create: %v", stored)
	}
	// Only what differs from what the create left is sent.
	patch := lastPatch(t, api)
	if len(api.targetPatches) != 1 || !reflect.DeepEqual(patch["ladder"], map[string]any{"archiveAfterDays": float64(90)}) ||
		!reflect.DeepEqual(patch["thresholds"], map[string]any{"createAccountThresholdPercent": float64(25)}) || len(patch) != 4 {
		t.Fatalf("PATCH after create: %v", api.targetPatches)
	}
	// What the API set, and null as never.
	want(t, got, "pre_hire_days", float64(14))
	want(t, got, "delete_after_days", float64(-1))
	want(t, got, "enforcement_mode", "additive")
	want(t, got, "bind_password", "first")
	// The API fills in connector defaults; the configuration is kept as written.
	want(t, got, "config", `{ "baseUrl": "https://scim.example" }`)
	h.noChanges(target, h.read(target, state), config)

	// A new credential is the only thing sent.
	config["bind_password"] = str("second")
	state = h.mustApply(target, state, config)
	if !reflect.DeepEqual(lastPatch(t, api), row{"bindPassword": "second"}) || !reflect.DeepEqual(api.targetSecrets[id], []string{"first", "second"}) {
		t.Fatalf("rotation sent %v, secrets %v", lastPatch(t, api), api.targetSecrets[id])
	}

	// Never, a cleared schedule, and the window removed: it is turned off.
	config["archive_after_days"] = number(-1)
	delete(config, "schedule")
	delete(config, "maintenance_window")
	delete(config, "max_attempts")
	state = h.mustApply(target, state, config)
	patch = lastPatch(t, api)
	ladder, _ := patch["ladder"].(map[string]any)
	if v, sent := ladder["archiveAfterDays"]; !sent || v != nil {
		t.Fatalf("never sent as %v", patch)
	}
	if v, sent := patch["schedule"]; !sent || v != nil {
		t.Fatalf("cleared schedule sent as %v", patch)
	}
	stored = api.targets[id]
	if stored["maintenanceWindowEnabled"] != false || len(stored["maintenanceWindowDays"].([]any)) != 2 {
		t.Fatalf("window after removal: %v", stored)
	}
	got = h.fields(state)
	want(t, got, "archive_after_days", float64(-1))
	want(t, got, "schedule", nil)
	h.noChanges(target, h.read(target, state), config)
	// Values left out keep what the API has.
	want(t, got, "max_attempts", float64(5))

	// A setting the configuration leaves out is not compared; one it states is.
	api.targets[id]["config"].(row)["pageSize"] = 500
	h.noChanges(target, h.read(target, state), config)
	api.targets[id]["config"].(row)["baseUrl"] = "https://other.example"
	drifted := h.read(target, state)
	if p, _ := h.plan(target, drifted, config); p.state.Equal(drifted) {
		t.Fatal("a changed baseUrl plans no change")
	}
	state = h.mustApply(target, drifted, config)
	if api.targets[id]["config"].(row)["baseUrl"] != "https://scim.example" {
		t.Fatalf("config after apply: %v", api.targets[id]["config"])
	}

	// A setting the target cannot have is refused, naming the request.
	config["mirror_org_units"] = boolean(true)
	if _, msg := h.apply(target, state, config); !strings.Contains(msg, "PATCH /targets/"+id+" failed: 422") {
		t.Fatalf("mirror on scim: %q", msg)
	}
	delete(config, "mirror_org_units")

	// A name in use is refused.
	if _, msg := h.apply(target, tftypes.Value{}, config); !strings.Contains(msg, "POST /targets failed: 409") {
		t.Fatalf("duplicate name: %q", msg)
	}

	// Empty: destroy asks, then confirms.
	h.mustApply(target, state, nil)
	if len(api.targets) != 0 || api.called("DELETE /targets/") != 2 {
		t.Fatalf("%d targets after %d deletes", len(api.targets), api.called("DELETE /targets/"))
	}
	if !h.read(target, state).IsNull() {
		t.Fatal("a deleted target still reads as present")
	}
}

func TestTargetSystemCreateSendsNoUpdateWithoutMoreSettings(t *testing.T) {
	api, h := setup(t, nil)
	config := attrs{"name": str("AD"), "type": str("activeDirectory"), "bind_password": str("first"), "config": str(`{"url":"ldaps://dc.example"}`)}
	state := h.mustApply(target, tftypes.Value{}, config)
	if len(api.targetPatches) != 0 {
		t.Fatalf("PATCH sent: %v", api.targetPatches)
	}
	// The API's default for a directory that can delete.
	want(t, h.fields(state), "delete_after_days", float64(30))
	h.noChanges(target, h.read(target, state), config)

	config["delete_after_days"] = number(-1)
	state = h.mustApply(target, state, config)
	if v, set := api.targets[h.fields(state)["id"].(string)]["deleteAfterDays"]; !set || v != nil {
		t.Fatalf("deleteAfterDays is %v", v)
	}
	h.noChanges(target, h.read(target, state), config)
}

func TestTargetSystemImportAndDestroyWithRecords(t *testing.T) {
	api, h := setup(t, nil)
	config := attrs{"name": str("AD"), "type": str("activeDirectory"), "bind_password": str("first"), "config": str(`{"url":"ldaps://dc.example"}`)}
	created := h.fields(h.mustApply(target, tftypes.Value{}, config))
	id := created["id"].(string)

	// Imported by name: no credential to read, and the configuration as the API has it.
	state, msg := h.importState(target, "AD")
	if msg != "" {
		t.Fatal(msg)
	}
	got := h.fields(state)
	want(t, got, "id", id)
	want(t, got, "bind_password", nil)
	if _, msg := h.importState(target, "Nothing"); !strings.Contains(msg, `No target system is named "Nothing"`) {
		t.Fatalf("import of a missing name: %q", msg)
	}
	// The next apply sends the credential and the configuration as written.
	state = h.mustApply(target, state, config)
	if patch := lastPatch(t, api); patch["bindPassword"] != "first" || patch["config"] == nil || len(patch) != 2 {
		t.Fatalf("PATCH after import: %v", patch)
	}
	h.noChanges(target, h.read(target, state), config)

	// Syntra still has records: destroy is refused with the numbers.
	api.targetCounts[id] = row{"accounts": 12, "rules": 3, "entitlements": 40}
	_, msg = h.apply(target, state, nil)
	if !strings.Contains(msg, `Target "AD" has 12 accounts, 3 rules and 40 entitlements in Syntra. Set force_destroy = true, apply, then destroy again.`) {
		t.Fatalf("destroy with records: %q", msg)
	}
	if len(api.targets) != 1 {
		t.Fatal("the target was deleted")
	}

	// force_destroy is the provider's own: setting it sends nothing.
	patches := len(api.targetPatches)
	config["force_destroy"] = boolean(true)
	state = h.mustApply(target, state, config)
	if len(api.targetPatches) != patches {
		t.Fatalf("force_destroy sent %v", lastPatch(t, api))
	}
	h.noChanges(target, h.read(target, state), config)
	h.mustApply(target, state, nil)
	if len(api.targets) != 0 {
		t.Fatal("the target is still there")
	}
}

func TestTargetSystemTypeChangeReplaces(t *testing.T) {
	_, h := setup(t, nil)
	config := attrs{"name": str("AD"), "type": str("activeDirectory"), "bind_password": str("first"), "config": str(`{"url":"ldaps://dc.example"}`)}
	state := h.mustApply(target, tftypes.Value{}, config)
	config["type"] = str("entraId")
	if p, _ := h.plan(target, state, config); len(p.replaces) != 1 || !strings.Contains(p.replaces[0], "type") {
		t.Fatalf("type change replaces %v", p.replaces)
	}
}
