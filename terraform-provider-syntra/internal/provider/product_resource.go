package provider

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/setvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type productResource struct{ c *client.Client }

type productModel struct {
	ID                     types.String         `tfsdk:"id"`
	Name                   types.String         `tfsdk:"name"`
	Slug                   types.String         `tfsdk:"slug"`
	Description            types.String         `tfsdk:"description"`
	Category               types.String         `tfsdk:"category"`
	IconURL                types.String         `tfsdk:"icon_url"`
	RequestInstructions    types.String         `tfsdk:"request_instructions"`
	Kind                   types.String         `tfsdk:"kind"`
	AudienceCondition      jsontypes.Normalized `tfsdk:"audience_condition"`
	WorkflowID             types.String         `tfsdk:"workflow_id"`
	FormSchema             jsontypes.Normalized `tfsdk:"form_schema"`
	DurationMode           types.String         `tfsdk:"duration_mode"`
	DefaultDurationMinutes types.Int64          `tfsdk:"default_duration_minutes"`
	MaxDurationMinutes     types.Int64          `tfsdk:"max_duration_minutes"`
	OwnerPersonID          types.String         `tfsdk:"owner_person_id"`
	OwnerGroupID           types.String         `tfsdk:"owner_group_id"`
	Status                 types.String         `tfsdk:"status"`
	Grants                 types.Set            `tfsdk:"grants"`
}

type productGrantModel struct {
	ResourceType   types.String `tfsdk:"resource_type"`
	ResourceID     types.String `tfsdk:"resource_id"`
	TargetSystemID types.String `tfsdk:"target_system_id"`
	Optional       types.Bool   `tfsdk:"optional"`
}

var productGrantType = types.ObjectType{AttrTypes: map[string]attr.Type{
	"resource_type":    types.StringType,
	"resource_id":      types.StringType,
	"target_system_id": types.StringType,
	"optional":         types.BoolType,
}}

type apiProductGrant struct {
	ResourceType   string  `json:"resourceType"`
	ResourceID     string  `json:"resourceId"`
	TargetSystemID *string `json:"targetSystemId"`
	Optional       bool    `json:"optional"`
}

type apiProduct struct {
	ID                     string            `json:"id"`
	Name                   string            `json:"name"`
	Slug                   string            `json:"slug"`
	Description            *string           `json:"description"`
	Category               *string           `json:"category"`
	IconURL                *string           `json:"iconUrl"`
	RequestInstructions    *string           `json:"requestInstructions"`
	Kind                   string            `json:"kind"`
	AudienceCondition      json.RawMessage   `json:"audienceCondition"`
	WorkflowID             string            `json:"workflowId"`
	FormSchema             json.RawMessage   `json:"formSchema"`
	DurationMode           string            `json:"durationMode"`
	DefaultDurationMinutes *int64            `json:"defaultDurationMinutes"`
	MaxDurationMinutes     *int64            `json:"maxDurationMinutes"`
	OwnerPersonID          *string           `json:"ownerPersonId"`
	OwnerGroupID           *string           `json:"ownerGroupId"`
	Status                 string            `json:"status"`
	Grants                 []apiProductGrant `json:"grants"`
}

func isJSONNull(raw json.RawMessage) bool { return len(raw) == 0 || string(raw) == "null" }

// model keeps form_schema null from prev when the product has no form: the
// API stores an empty list for a form left out.
func (p apiProduct) model(ctx context.Context, prev productModel, diags *diag.Diagnostics) productModel {
	grants := []productGrantModel{}
	for _, g := range p.Grants {
		grants = append(grants, productGrantModel{
			ResourceType:   types.StringValue(g.ResourceType),
			ResourceID:     types.StringValue(g.ResourceID),
			TargetSystemID: optString(g.TargetSystemID),
			Optional:       types.BoolValue(g.Optional),
		})
	}
	set, d := types.SetValueFrom(ctx, productGrantType, grants)
	diags.Append(d...)

	audience := jsontypes.NewNormalizedNull()
	if !isJSONNull(p.AudienceCondition) {
		audience = jsontypes.NewNormalizedValue(string(p.AudienceCondition))
	}
	form := jsontypes.NewNormalizedNull()
	var fields []any
	empty := json.Unmarshal(p.FormSchema, &fields) == nil && len(fields) == 0
	if !isJSONNull(p.FormSchema) && !(empty && prev.FormSchema.IsNull()) {
		form = jsontypes.NewNormalizedValue(string(p.FormSchema))
	}
	return productModel{
		ID:                     types.StringValue(p.ID),
		Name:                   types.StringValue(p.Name),
		Slug:                   types.StringValue(p.Slug),
		Description:            optString(p.Description),
		Category:               optString(p.Category),
		IconURL:                optString(p.IconURL),
		RequestInstructions:    optString(p.RequestInstructions),
		Kind:                   types.StringValue(p.Kind),
		AudienceCondition:      audience,
		WorkflowID:             types.StringValue(p.WorkflowID),
		FormSchema:             form,
		DurationMode:           types.StringValue(p.DurationMode),
		DefaultDurationMinutes: optInt(p.DefaultDurationMinutes),
		MaxDurationMinutes:     optInt(p.MaxDurationMinutes),
		OwnerPersonID:          optString(p.OwnerPersonID),
		OwnerGroupID:           optString(p.OwnerGroupID),
		Status:                 types.StringValue(p.Status),
		Grants:                 set,
	}
}

// body is the whole object, as create and update take it.
func (m productModel) body(ctx context.Context, diags *diag.Diagnostics) map[string]any {
	var grants []productGrantModel
	diags.Append(m.Grants.ElementsAs(ctx, &grants, false)...)
	list := []map[string]any{}
	for _, g := range grants {
		list = append(list, map[string]any{
			"resourceType":   g.ResourceType.ValueString(),
			"resourceId":     g.ResourceID.ValueString(),
			"targetSystemId": strPtr(g.TargetSystemID),
			"optional":       g.Optional.ValueBool(),
		})
	}
	var audience any
	if !m.AudienceCondition.IsNull() {
		audience = json.RawMessage(m.AudienceCondition.ValueString())
	}
	form := json.RawMessage("[]")
	if !m.FormSchema.IsNull() {
		form = json.RawMessage(m.FormSchema.ValueString())
	}
	return map[string]any{
		"name":                   m.Name.ValueString(),
		"slug":                   m.Slug.ValueString(),
		"description":            strPtr(m.Description),
		"category":               strPtr(m.Category),
		"iconUrl":                strPtr(m.IconURL),
		"requestInstructions":    strPtr(m.RequestInstructions),
		"kind":                   m.Kind.ValueString(),
		"grants":                 list,
		"audienceCondition":      audience,
		"workflowId":             m.WorkflowID.ValueString(),
		"formSchema":             form,
		"durationMode":           m.DurationMode.ValueString(),
		"defaultDurationMinutes": intPtr(m.DefaultDurationMinutes),
		"maxDurationMinutes":     intPtr(m.MaxDurationMinutes),
		"ownerPersonId":          strPtr(m.OwnerPersonID),
		"ownerGroupId":           strPtr(m.OwnerGroupID),
		"status":                 m.Status.ValueString(),
	}
}

func newProductResource() resource.Resource { return &productResource{} }

func (r *productResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_product"
}

func (r *productResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	minutes := []validator.Int64{int64validator.AtLeast(60)}
	resp.Schema = schema.Schema{
		MarkdownDescription: "A product people request in the access catalog. Destroying it retires it; the slug is free again. Token scopes: `automate.read`, `automate.manage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{Required: true},
			"slug": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "Unique among products that are not retired.",
			},
			"description":          schema.StringAttribute{Optional: true},
			"category":             schema.StringAttribute{Optional: true},
			"icon_url":             schema.StringAttribute{Optional: true},
			"request_instructions": schema.StringAttribute{Optional: true},
			"kind": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "`targetEntitlement`, `application` or `localGroup`.",
				Validators:          []validator.String{stringvalidator.OneOf("targetEntitlement", "application", "localGroup")},
			},
			"audience_condition": schema.StringAttribute{
				Optional:            true,
				CustomType:          jsontypes.NormalizedType{},
				MarkdownDescription: "Who may request the product, as JSON. Left out, nobody may. Compared as JSON, not as text.",
				PlanModifiers:       []planmodifier.String{sameJSONKeepsState{}},
			},
			"workflow_id": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "The approval workflow.",
			},
			"form_schema": schema.StringAttribute{
				Optional:            true,
				CustomType:          jsontypes.NormalizedType{},
				MarkdownDescription: "The request form's fields, as a JSON list. Left out, the request has no form. Compared as JSON, not as text.",
				PlanModifiers:       []planmodifier.String{sameJSONKeepsState{}},
			},
			"duration_mode": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "`permanent`, `fixed` or `requesterChoice`.",
				Validators:          []validator.String{stringvalidator.OneOf("permanent", "fixed", "requesterChoice")},
			},
			"default_duration_minutes": schema.Int64Attribute{
				Optional:            true,
				MarkdownDescription: "At least 60.",
				Validators:          minutes,
			},
			"max_duration_minutes": schema.Int64Attribute{
				Optional:            true,
				MarkdownDescription: "At least 60.",
				Validators:          minutes,
			},
			"owner_person_id": schema.StringAttribute{Optional: true},
			"owner_group_id":  schema.StringAttribute{Optional: true},
			"status": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("draft"),
				MarkdownDescription: "`draft` or `active`. Default `draft`. Destroy the resource to retire the product.",
				Validators:          []validator.String{stringvalidator.OneOf("draft", "active")},
			},
			"grants": schema.SetNestedAttribute{
				Required:            true,
				MarkdownDescription: "What an approved request grants. At least one.",
				Validators:          []validator.Set{setvalidator.SizeAtLeast(1)},
				NestedObject: schema.NestedAttributeObject{
					Attributes: map[string]schema.Attribute{
						"resource_type": schema.StringAttribute{
							Required:            true,
							MarkdownDescription: "`entitlement`, `application` or `group`. It must match `kind`.",
							Validators:          []validator.String{stringvalidator.OneOf("entitlement", "application", "group")},
						},
						"resource_id": schema.StringAttribute{Required: true},
						"target_system_id": schema.StringAttribute{
							Optional:            true,
							MarkdownDescription: "The entitlement's target system. Entitlements only.",
						},
						"optional": schema.BoolAttribute{
							Optional: true,
							Computed: true,
							Default:  booldefault.StaticBool(false),
						},
					},
				},
			},
		},
	}
}

func (r *productResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *productResource) get(ctx context.Context, id string) (apiProduct, error) {
	var out apiProduct
	return out, r.c.Do(ctx, http.MethodGet, "/automate/products/"+url.PathEscape(id), nil, &out)
}

func (r *productResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan productModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	body := plan.body(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := r.c.Do(ctx, http.MethodPost, "/automate/products", body, &created); err != nil {
		resp.Diagnostics.AddError("Product not created", err.Error())
		return
	}
	// Recorded before the read: a failure there leaves a product that state knows.
	plan.ID = types.StringValue(created.ID)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
	out, err := r.get(ctx, created.ID)
	if err != nil {
		resp.Diagnostics.AddError("Product not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(ctx, plan, &resp.Diagnostics))...)
}

func (r *productResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state productModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	out, err := r.get(ctx, state.ID.ValueString())
	if client.IsNotFound(err) || (err == nil && out.Status == "retired") {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Product not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(ctx, state, &resp.Diagnostics))...)
}

func (r *productResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan productModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	body := plan.body(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	id := plan.ID.ValueString()
	if err := r.c.Do(ctx, http.MethodPut, "/automate/products/"+url.PathEscape(id), body, nil); err != nil {
		resp.Diagnostics.AddError("Product not updated", err.Error())
		return
	}
	out, err := r.get(ctx, id)
	if err != nil {
		resp.Diagnostics.AddError("Product not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(ctx, plan, &resp.Diagnostics))...)
}

// Delete retires the product: the API has no delete. The update takes the
// whole object, so the stored one is sent with the new status.
func (r *productResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state productModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	body := state.body(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	body["status"] = "retired"
	err := r.c.Do(ctx, http.MethodPut, "/automate/products/"+url.PathEscape(state.ID.ValueString()), body, nil)
	// A product that is gone answers 422 with the type not-found.
	if err != nil && !client.IsNotFound(err) && !client.IsKind(err, "not-found") {
		resp.Diagnostics.AddError("Product not retired", err.Error())
	}
}

func (r *productResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	id := req.ID
	if !isUUID(id) {
		var list struct {
			Products []apiProduct `json:"products"`
		}
		if err := r.c.Do(ctx, http.MethodGet, "/automate/products", nil, &list); err != nil {
			resp.Diagnostics.AddError("Product not found", err.Error())
			return
		}
		found := ""
		for _, p := range list.Products {
			if p.Slug == id && p.Status != "retired" {
				found = p.ID
			}
		}
		if found == "" {
			resp.Diagnostics.AddError("Product not found", "No product that is not retired has the slug \""+id+"\".")
			return
		}
		id = found
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
