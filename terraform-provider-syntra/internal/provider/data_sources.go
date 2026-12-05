package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

// ---- syntra_group ----

type groupDataSource struct{ c *client.Client }

func newGroupDataSource() datasource.DataSource { return &groupDataSource{} }

func (d *groupDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_group"
}

func (d *groupDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "Looks up a group by `id` or by `name`. Token scope: `directory.read`.",
		Attributes: map[string]schema.Attribute{
			"id":          schema.StringAttribute{Optional: true, Computed: true},
			"name":        schema.StringAttribute{Optional: true, Computed: true, MarkdownDescription: "The exact name of an active group."},
			"description": schema.StringAttribute{Computed: true},
			"status":      schema.StringAttribute{Computed: true},
			"source_id":   schema.StringAttribute{Computed: true},
		},
	}
}

func (d *groupDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (d *groupDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var cfg groupModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, name := cfg.ID.ValueString(), cfg.Name.ValueString()
	if (id == "") == (name == "") {
		resp.Diagnostics.AddError("Lookup not valid", "Set exactly one of id and name.")
		return
	}
	var out apiGroup
	if id != "" {
		if err := d.c.Do(ctx, http.MethodGet, "/groups/"+url.PathEscape(id), nil, &out); err != nil {
			resp.Diagnostics.AddError("Group not read", err.Error())
			return
		}
	} else {
		found, err := findGroupByName(ctx, d.c, name)
		if err != nil {
			resp.Diagnostics.AddError("Group not read", err.Error())
			return
		}
		if found == nil {
			resp.Diagnostics.AddError("Group not found", "No active group is named \""+name+"\".")
			return
		}
		out = *found
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

// ---- syntra_person ----

type personDataSource struct{ c *client.Client }

type personModel struct {
	ID            types.String `tfsdk:"id"`
	BusinessEmail types.String `tfsdk:"business_email"`
	ExternalID    types.String `tfsdk:"external_id"`
	GivenName     types.String `tfsdk:"given_name"`
	FamilyName    types.String `tfsdk:"family_name"`
	Status        types.String `tfsdk:"status"`
}

type apiPerson struct {
	ID            string  `json:"id"`
	GivenName     string  `json:"givenName"`
	FamilyName    string  `json:"familyName"`
	BusinessEmail *string `json:"businessEmail"`
	ExternalID    *string `json:"externalId"`
	Status        string  `json:"status"`
}

func (p apiPerson) model() personModel {
	return personModel{
		ID:            types.StringValue(p.ID),
		BusinessEmail: optString(p.BusinessEmail),
		ExternalID:    optString(p.ExternalID),
		GivenName:     types.StringValue(p.GivenName),
		FamilyName:    types.StringValue(p.FamilyName),
		Status:        types.StringValue(p.Status),
	}
}

func newPersonDataSource() datasource.DataSource { return &personDataSource{} }

func (d *personDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_person"
}

func (d *personDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "Looks up a person by `id`, `business_email` or `external_id`. Token scope: `identity.read`.",
		Attributes: map[string]schema.Attribute{
			"id":             schema.StringAttribute{Optional: true, Computed: true},
			"business_email": schema.StringAttribute{Optional: true, Computed: true},
			"external_id":    schema.StringAttribute{Optional: true, Computed: true},
			"given_name":     schema.StringAttribute{Computed: true},
			"family_name":    schema.StringAttribute{Computed: true},
			"status":         schema.StringAttribute{Computed: true},
		},
	}
}

func (d *personDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (d *personDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var cfg personModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	id, email, external := cfg.ID.ValueString(), cfg.BusinessEmail.ValueString(), cfg.ExternalID.ValueString()
	set := 0
	for _, v := range []string{id, email, external} {
		if v != "" {
			set++
		}
	}
	if set != 1 {
		resp.Diagnostics.AddError("Lookup not valid", "Set exactly one of id, business_email and external_id.")
		return
	}
	if id != "" {
		var out apiPerson
		if err := d.c.Do(ctx, http.MethodGet, "/persons/"+url.PathEscape(id), nil, &out); err != nil {
			resp.Diagnostics.AddError("Person not read", err.Error())
			return
		}
		resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
		return
	}

	field, value := "business_email", email
	if external != "" {
		field, value = "external_id", external
	}
	var matches []apiPerson
	err := d.c.Pages(ctx, "/persons", url.Values{"q": {value}}, "persons", func(raw json.RawMessage) (bool, error) {
		var p apiPerson
		if err := json.Unmarshal(raw, &p); err != nil {
			return false, err
		}
		got := p.ExternalID
		if field == "business_email" {
			got = p.BusinessEmail
		}
		// Email addresses compare without case; external ids exactly.
		if got != nil && (*got == value || (field == "business_email" && strings.EqualFold(*got, value))) {
			matches = append(matches, p)
		}
		return true, nil
	})
	if err != nil {
		resp.Diagnostics.AddError("Person not read", err.Error())
		return
	}
	switch len(matches) {
	case 1:
		resp.Diagnostics.Append(resp.State.Set(ctx, matches[0].model())...)
	case 0:
		resp.Diagnostics.AddError("Person not found", "No person has the "+field+" \""+value+"\".")
	default:
		resp.Diagnostics.AddError("Person not unique", "More than one person has the "+field+" \""+value+"\". Look the person up by id.")
	}
}
