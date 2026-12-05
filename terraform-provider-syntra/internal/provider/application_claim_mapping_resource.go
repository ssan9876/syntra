package provider

import (
	"context"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type applicationClaimMappingResource struct{ c *client.Client }

type claimMappingModel struct {
	ID               types.String `tfsdk:"id"`
	ApplicationID    types.String `tfsdk:"application_id"`
	Protocol         types.String `tfsdk:"protocol"`
	ClaimName        types.String `tfsdk:"claim_name"`
	NameFormat       types.String `tfsdk:"name_format"`
	SourceKind       types.String `tfsdk:"source_kind"`
	SourceField      types.String `tfsdk:"source_field"`
	ContractStrategy types.String `tfsdk:"contract_strategy"`
	LiteralValue     types.String `tfsdk:"literal_value"`
	ReleaseScope     types.String `tfsdk:"release_scope"`
	MultiValued      types.Bool   `tfsdk:"multi_valued"`
}

type apiClaimMapping struct {
	ID               string  `json:"id"`
	Protocol         string  `json:"protocol"`
	ClaimName        string  `json:"claimName"`
	NameFormat       string  `json:"nameFormat"`
	SourceKind       string  `json:"sourceKind"`
	SourceField      *string `json:"sourceField"`
	ContractStrategy string  `json:"contractStrategy"`
	LiteralValue     *string `json:"literalValue"`
	ReleaseScope     *string `json:"releaseScope"`
	MultiValued      bool    `json:"multiValued"`
}

func (c apiClaimMapping) model(applicationID string) claimMappingModel {
	return claimMappingModel{
		ID:               types.StringValue(c.ID),
		ApplicationID:    types.StringValue(applicationID),
		Protocol:         types.StringValue(c.Protocol),
		ClaimName:        types.StringValue(c.ClaimName),
		NameFormat:       types.StringValue(c.NameFormat),
		SourceKind:       types.StringValue(c.SourceKind),
		SourceField:      optString(c.SourceField),
		ContractStrategy: types.StringValue(c.ContractStrategy),
		LiteralValue:     optString(c.LiteralValue),
		ReleaseScope:     optString(c.ReleaseScope),
		MultiValued:      types.BoolValue(c.MultiValued),
	}
}

func newApplicationClaimMappingResource() resource.Resource {
	return &applicationClaimMappingResource{}
}

func (r *applicationClaimMappingResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_application_claim_mapping"
}

func (r *applicationClaimMappingResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	// Set by the API when left out, and replaced when changed.
	defaulted := []planmodifier.String{stringplanmodifier.UseStateForUnknown(), stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		MarkdownDescription: "A claim or attribute an application receives at sign-in. Every change replaces the mapping. Import as `<application_id>/<id>`. Token scopes: `access.read`, `access.manage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"application_id": schema.StringAttribute{Required: true, PlanModifiers: replace},
			"protocol": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "`saml` or `oidc`.",
				PlanModifiers:       replace,
				Validators:          []validator.String{stringvalidator.OneOf("saml", "oidc")},
			},
			"claim_name": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "Unique per protocol in the application.",
				PlanModifiers:       replace,
			},
			"name_format": schema.StringAttribute{Optional: true, Computed: true, PlanModifiers: defaulted},
			"source_kind": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "`user`, `person`, `contract`, `attribute`, `groups` or `literal`.",
				PlanModifiers:       replace,
				Validators:          []validator.String{stringvalidator.OneOf("user", "person", "contract", "attribute", "groups", "literal")},
			},
			"source_field": schema.StringAttribute{Optional: true, PlanModifiers: replace},
			"contract_strategy": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				MarkdownDescription: "`primary` or `lowestSequence`.",
				PlanModifiers:       defaulted,
				Validators:          []validator.String{stringvalidator.OneOf("primary", "lowestSequence")},
			},
			"literal_value": schema.StringAttribute{Optional: true, PlanModifiers: replace},
			"release_scope": schema.StringAttribute{Optional: true, PlanModifiers: replace},
			"multi_valued": schema.BoolAttribute{
				Optional:      true,
				Computed:      true,
				PlanModifiers: []planmodifier.Bool{boolplanmodifier.UseStateForUnknown(), boolplanmodifier.RequiresReplace()},
			},
		},
	}
}

func (r *applicationClaimMappingResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func claimPath(applicationID, id string) string {
	p := "/applications/" + url.PathEscape(applicationID) + "/claims"
	if id != "" {
		p += "/" + url.PathEscape(id)
	}
	return p
}

func (r *applicationClaimMappingResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan claimMappingModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{
		"protocol":     plan.Protocol.ValueString(),
		"claimName":    plan.ClaimName.ValueString(),
		"sourceKind":   plan.SourceKind.ValueString(),
		"sourceField":  strPtr(plan.SourceField),
		"literalValue": strPtr(plan.LiteralValue),
		"releaseScope": strPtr(plan.ReleaseScope),
	}
	if v := strPtr(plan.NameFormat); v != nil {
		body["nameFormat"] = *v
	}
	if v := strPtr(plan.ContractStrategy); v != nil {
		body["contractStrategy"] = *v
	}
	if !plan.MultiValued.IsNull() && !plan.MultiValued.IsUnknown() {
		body["multiValued"] = plan.MultiValued.ValueBool()
	}
	appID := plan.ApplicationID.ValueString()
	var out apiClaimMapping
	if err := r.c.Do(ctx, http.MethodPost, claimPath(appID, ""), body, &out); err != nil {
		resp.Diagnostics.AddError("Claim mapping not created", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(appID))...)
}

func (r *applicationClaimMappingResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state claimMappingModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	appID := state.ApplicationID.ValueString()
	var out apiClaimMapping
	err := r.c.Do(ctx, http.MethodGet, claimPath(appID, state.ID.ValueString()), nil, &out)
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Claim mapping not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(appID))...)
}

// Update is never called: every attribute replaces the resource.
func (r *applicationClaimMappingResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan claimMappingModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *applicationClaimMappingResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state claimMappingModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.c.Do(ctx, http.MethodDelete, claimPath(state.ApplicationID.ValueString(), state.ID.ValueString()), nil, nil)
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Claim mapping not removed", err.Error())
	}
}

func (r *applicationClaimMappingResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	appID, id, ok := splitID(req.ID)
	if !ok {
		resp.Diagnostics.AddError("Import id not valid", "Use <application_id>/<id>.")
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("application_id"), appID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
