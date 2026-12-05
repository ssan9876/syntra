package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type groupResource struct{ c *client.Client }

type groupModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Description types.String `tfsdk:"description"`
	Status      types.String `tfsdk:"status"`
	SourceID    types.String `tfsdk:"source_id"`
}

type apiGroup struct {
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	Description    *string         `json:"description"`
	Status         string          `json:"status"`
	SourceID       *string         `json:"sourceId"`
	MembershipRule json.RawMessage `json:"membershipRule"`
}

func (g apiGroup) model() groupModel {
	return groupModel{
		ID:          types.StringValue(g.ID),
		Name:        types.StringValue(g.Name),
		Description: optString(g.Description),
		Status:      types.StringValue(g.Status),
		SourceID:    optString(g.SourceID),
	}
}

func newGroupResource() resource.Resource { return &groupResource{} }

func (r *groupResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_group"
}

func (r *groupResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "A group. Destroying it deactivates the group; its name is free again. Token scopes: `directory.read`, `directory.write`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name":        schema.StringAttribute{Required: true, MarkdownDescription: "Unique among active groups."},
			"description": schema.StringAttribute{Optional: true},
			"status": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"source_id": schema.StringAttribute{
				Computed:            true,
				MarkdownDescription: "The source that owns the group, if any. A group with one cannot be changed here.",
				PlanModifiers:       []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *groupResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *groupResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan groupModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{"name": plan.Name.ValueString()}
	if d := strPtr(plan.Description); d != nil {
		body["description"] = *d
	}
	var out apiGroup
	if err := r.c.Do(ctx, http.MethodPost, "/groups", body, &out); err != nil {
		resp.Diagnostics.AddError("Group not created", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

func (r *groupResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state groupModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out apiGroup
	err := r.c.Do(ctx, http.MethodGet, "/groups/"+url.PathEscape(state.ID.ValueString()), nil, &out)
	// A deactivated group is a destroyed one.
	if client.IsNotFound(err) || (err == nil && out.Status != "active") {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Group not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

func (r *groupResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan groupModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{"name": plan.Name.ValueString(), "description": strPtr(plan.Description)}
	var out apiGroup
	if err := r.c.Do(ctx, http.MethodPatch, "/groups/"+url.PathEscape(plan.ID.ValueString()), body, &out); err != nil {
		resp.Diagnostics.AddError("Group not updated", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

func (r *groupResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state groupModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{"reason": "Removed by Terraform"}
	err := r.c.Do(ctx, http.MethodPost, "/groups/"+url.PathEscape(state.ID.ValueString())+"/deactivate", body, nil)
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Group not deactivated", err.Error())
	}
}

// findGroupByName returns the active group with exactly this name, or nil.
func findGroupByName(ctx context.Context, c *client.Client, name string) (*apiGroup, error) {
	var found *apiGroup
	err := c.Pages(ctx, "/groups", url.Values{"q": {name}, "status": {"active"}}, "groups", func(raw json.RawMessage) (bool, error) {
		var g apiGroup
		if err := json.Unmarshal(raw, &g); err != nil {
			return false, err
		}
		if g.Name == name {
			found = &g
			return false, nil
		}
		return true, nil
	})
	return found, err
}

func (r *groupResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	id := req.ID
	if !isUUID(id) {
		g, err := findGroupByName(ctx, r.c, id)
		if err != nil {
			resp.Diagnostics.AddError("Group not found", err.Error())
			return
		}
		if g == nil {
			resp.Diagnostics.AddError("Group not found", "No active group is named \""+id+"\".")
			return
		}
		id = g.ID
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
