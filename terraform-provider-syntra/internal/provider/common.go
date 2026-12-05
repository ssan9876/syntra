package provider

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

var uuidShape = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

func isUUID(v string) bool { return uuidShape.MatchString(v) }

// clientFrom reads the client the provider configured. It is nil before the
// provider is configured, which is not an error.
func clientFrom(data any, diags *diag.Diagnostics) *client.Client {
	if data == nil {
		return nil
	}
	c, ok := data.(*client.Client)
	if !ok {
		diags.AddError("Provider data not valid", fmt.Sprintf("Got %T. Report this to the provider's authors.", data))
		return nil
	}
	return c
}

// optString is a nullable API string as an attribute; "" reads as null.
func optString(v *string) types.String {
	if v == nil || *v == "" {
		return types.StringNull()
	}
	return types.StringValue(*v)
}

// strPtr is an attribute as a nullable API string.
func strPtr(v types.String) *string {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	s := v.ValueString()
	return &s
}

// splitID splits an import id of the form <parent>/<id>.
func splitID(id string) (string, string, bool) {
	parent, child, ok := strings.Cut(id, "/")
	return parent, child, ok && parent != "" && child != "" && !strings.Contains(child, "/")
}
