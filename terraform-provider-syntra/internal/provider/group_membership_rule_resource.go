package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"reflect"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type groupMembershipRuleResource struct{ c *client.Client }

type groupMembershipRuleModel struct {
	ID      types.String         `tfsdk:"id"`
	GroupID types.String         `tfsdk:"group_id"`
	Rule    jsontypes.Normalized `tfsdk:"rule"`
}

func newGroupMembershipRuleResource() resource.Resource { return &groupMembershipRuleResource{} }

func (r *groupMembershipRuleResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_group_membership_rule"
}

func (r *groupMembershipRuleResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "The rule that decides a group's members. It applies as soon as it is written. Token scopes: `directory.read`, `directory.write`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"group_id": schema.StringAttribute{
				Required:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"rule": schema.StringAttribute{
				Required:            true,
				CustomType:          jsontypes.NormalizedType{},
				MarkdownDescription: "The rule as JSON, such as `jsonencode({ all = [...] })`. Compared as JSON, not as text.",
				PlanModifiers:       []planmodifier.String{sameJSONKeepsState{}},
			},
		},
	}
}

// sameJSONKeepsState plans no change when the configured rule is the stored
// one written differently: other spacing or key order, as after an import.
type sameJSONKeepsState struct{}

func (sameJSONKeepsState) Description(context.Context) string {
	return "Plans no change when the rule is the same JSON."
}

func (m sameJSONKeepsState) MarkdownDescription(ctx context.Context) string {
	return m.Description(ctx)
}

func (sameJSONKeepsState) PlanModifyString(_ context.Context, req planmodifier.StringRequest, resp *planmodifier.StringResponse) {
	if req.StateValue.IsNull() || req.PlanValue.IsNull() || req.PlanValue.IsUnknown() {
		return
	}
	var state, plan any
	if json.Unmarshal([]byte(req.StateValue.ValueString()), &state) != nil || json.Unmarshal([]byte(req.PlanValue.ValueString()), &plan) != nil {
		return
	}
	if reflect.DeepEqual(state, plan) {
		resp.PlanValue = req.StateValue
	}
}

func (r *groupMembershipRuleResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *groupMembershipRuleResource) put(ctx context.Context, groupID string, rule json.RawMessage) error {
	return r.c.Do(ctx, http.MethodPut, "/groups/"+url.PathEscape(groupID)+"/rule", map[string]any{"rule": rule}, nil)
}

func (r *groupMembershipRuleResource) write(ctx context.Context, plan groupMembershipRuleModel) (groupMembershipRuleModel, error) {
	groupID := plan.GroupID.ValueString()
	if err := r.put(ctx, groupID, json.RawMessage(plan.Rule.ValueString())); err != nil {
		return plan, err
	}
	plan.ID = types.StringValue(groupID)
	return plan, nil
}

func (r *groupMembershipRuleResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan groupMembershipRuleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	state, err := r.write(ctx, plan)
	if err != nil {
		resp.Diagnostics.AddError("Membership rule not set", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *groupMembershipRuleResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan groupMembershipRuleModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	state, err := r.write(ctx, plan)
	if err != nil {
		resp.Diagnostics.AddError("Membership rule not set", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *groupMembershipRuleResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state groupMembershipRuleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out apiGroup
	err := r.c.Do(ctx, http.MethodGet, "/groups/"+url.PathEscape(state.ID.ValueString()), nil, &out)
	if client.IsNotFound(err) || (err == nil && (len(out.MembershipRule) == 0 || string(out.MembershipRule) == "null")) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Membership rule not read", err.Error())
		return
	}
	state.GroupID = types.StringValue(out.ID)
	state.Rule = jsontypes.NewNormalizedValue(string(out.MembershipRule))
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *groupMembershipRuleResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state groupMembershipRuleModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.put(ctx, state.ID.ValueString(), json.RawMessage("null"))
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Membership rule not removed", err.Error())
	}
}

func (r *groupMembershipRuleResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
