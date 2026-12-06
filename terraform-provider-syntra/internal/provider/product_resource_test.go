package provider

import (
	"reflect"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

const (
	testWorkflowID = "00000000-0000-4000-8000-0000000000a1"
	testAppID      = "00000000-0000-4000-8000-0000000000a2"
	testOtherAppID = "00000000-0000-4000-8000-0000000000a3"
)

func TestProductLifecycle(t *testing.T) {
	api, h := setup(t, nil)
	const name = "syntra_product"

	config := attrs{
		"name": str("CRM licence"), "slug": str("crm-licence"), "kind": str("application"),
		"workflow_id": str(testWorkflowID), "duration_mode": str("permanent"),
		// Written with spaces; the API answers compact.
		"audience_condition": str(`{ "all": [ { "field": "department", "equals": "Sales" } ] }`),
		"grants":             h.nestedSet(name, "grants", attrs{"resource_type": str("application"), "resource_id": str(testAppID)}),
	}
	state := h.mustApply(name, tftypes.Value{}, config)
	got := h.fields(state)
	id := got["id"].(string)
	want(t, got, "status", "draft")
	want(t, got, "form_schema", nil)
	stored := api.products[id]
	if stored["audienceCondition"] == nil || !reflect.DeepEqual(stored["formSchema"], []any{}) {
		t.Fatalf("stored audience %v, form %v", stored["audienceCondition"], stored["formSchema"])
	}
	grants := stored["grants"].([]row)
	if len(grants) != 1 || grants[0]["optional"] != false || grants[0]["resourceId"] != testAppID {
		t.Fatalf("stored grants %v", grants)
	}
	h.noChanges(name, h.read(name, state), config)

	// Import by slug reads the same product.
	imported, msg := h.importState(name, "crm-licence")
	if msg != "" {
		t.Fatal(msg)
	}
	want(t, h.fields(imported), "id", id)
	h.noChanges(name, imported, config)

	// A slug in use is refused, naming the request.
	if _, msg := h.apply(name, tftypes.Value{}, config); !strings.Contains(msg, "POST /automate/products failed: 409") {
		t.Fatalf("duplicate slug: %q", msg)
	}

	// The whole object is replaced: a second grant, a form, a duration, and nobody in the audience.
	config = attrs{
		"name": str("CRM seat"), "slug": str("crm-licence"), "kind": str("application"), "status": str("active"),
		"workflow_id": str(testWorkflowID), "duration_mode": str("fixed"), "default_duration_minutes": number(1440),
		"form_schema": str(`[{"key":"reason","label":"Reason","type":"text"}]`),
		"grants": h.nestedSet(name, "grants",
			attrs{"resource_type": str("application"), "resource_id": str(testAppID)},
			attrs{"resource_type": str("application"), "resource_id": str(testOtherAppID), "optional": boolean(true)},
		),
	}
	state = h.mustApply(name, state, config)
	stored = api.products[id]
	if stored["name"] != "CRM seat" || stored["status"] != "active" || stored["audienceCondition"] != nil || stored["defaultDurationMinutes"] != float64(1440) {
		t.Fatalf("stored after update: %v", stored)
	}
	if len(stored["grants"].([]row)) != 2 || len(stored["formSchema"].([]any)) != 1 {
		t.Fatalf("stored grants %v, form %v", stored["grants"], stored["formSchema"])
	}
	// The grants got new ids; the plan is still empty.
	h.noChanges(name, h.read(name, state), config)

	// Destroy retires, with the rest of the product as it was. The slug is free again.
	h.mustApply(name, state, nil)
	stored = api.products[id]
	if stored["status"] != "retired" || stored["name"] != "CRM seat" || len(stored["grants"].([]row)) != 2 {
		t.Fatalf("stored after destroy: %v", stored)
	}
	if !h.read(name, state).IsNull() {
		t.Fatal("a retired product still reads as present")
	}
	if _, msg := h.importState(name, "crm-licence"); !strings.Contains(msg, `No product that is not retired has the slug "crm-licence"`) {
		t.Fatalf("import of a retired slug: %q", msg)
	}
	h.mustApply(name, tftypes.Value{}, config)

	// A product that is gone is destroyed without an error.
	delete(api.products, id)
	h.mustApply(name, state, nil)
}

func TestProductKeepsAnEmptyFormAsWritten(t *testing.T) {
	_, h := setup(t, nil)
	const name = "syntra_product"
	config := attrs{
		"name": str("VPN"), "slug": str("vpn"), "kind": str("localGroup"), "workflow_id": str(testWorkflowID),
		"duration_mode": str("permanent"), "form_schema": str("[]"),
		"grants": h.nestedSet(name, "grants", attrs{"resource_type": str("group"), "resource_id": str(testAppID)}),
	}
	state := h.mustApply(name, tftypes.Value{}, config)
	want(t, h.fields(state), "form_schema", "[]")
	h.noChanges(name, h.read(name, state), config)
}
