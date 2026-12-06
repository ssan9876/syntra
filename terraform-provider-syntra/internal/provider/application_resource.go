package provider

import (
	"context"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type applicationResource struct{ c *client.Client }

type applicationModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	Slug        types.String `tfsdk:"slug"`
	Description types.String `tfsdk:"description"`
	IconURL     types.String `tfsdk:"icon_url"`
	Type        types.String `tfsdk:"type"`
	LaunchURL   types.String `tfsdk:"launch_url"`
	Category    types.String `tfsdk:"category"`
	Visibility  types.String `tfsdk:"visibility"`
	Status      types.String `tfsdk:"status"`
	CatalogKey  types.String `tfsdk:"catalog_key"`
	CreatedAt   types.String `tfsdk:"created_at"`
	SAML        types.Object `tfsdk:"saml"`
	OIDC        types.Object `tfsdk:"oidc"`
}

type apiApplication struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Slug        string  `json:"slug"`
	Description *string `json:"description"`
	IconURL     *string `json:"iconUrl"`
	LaunchURL   *string `json:"launchUrl"`
	Type        string  `json:"type"`
	Category    *string `json:"category"`
	CatalogKey  *string `json:"catalogKey"`
	Visibility  string  `json:"visibility"`
	Status      string  `json:"status"`
	CreatedAt   string  `json:"createdAt"`
}

// model has no SAML or OpenID Connect settings: they are read on their own.
func (a apiApplication) model() applicationModel {
	return applicationModel{
		ID:          types.StringValue(a.ID),
		Name:        types.StringValue(a.Name),
		Slug:        types.StringValue(a.Slug),
		Description: optString(a.Description),
		IconURL:     optString(a.IconURL),
		Type:        types.StringValue(a.Type),
		LaunchURL:   optString(a.LaunchURL),
		Category:    optString(a.Category),
		Visibility:  types.StringValue(a.Visibility),
		Status:      types.StringValue(a.Status),
		CatalogKey:  optString(a.CatalogKey),
		CreatedAt:   types.StringValue(a.CreatedAt),
		SAML:        types.ObjectNull(samlTypes),
		OIDC:        types.ObjectNull(oidcTypes),
	}
}

// replaceWhenCleared replaces the resource when a set value is removed: the
// API has no way to clear the field.
func replaceWhenCleared() planmodifier.String {
	return stringplanmodifier.RequiresReplaceIf(
		func(_ context.Context, req planmodifier.StringRequest, resp *stringplanmodifier.RequiresReplaceIfFuncResponse) {
			resp.RequiresReplace = !req.StateValue.IsNull() && req.PlanValue.IsNull()
		},
		"Removing the value replaces the application.",
		"Removing the value replaces the application.",
	)
}

func newApplicationResource() resource.Resource { return &applicationResource{} }

func (r *applicationResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_application"
}

func (r *applicationResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "An application on the portal, with its SAML or OpenID Connect settings. Token scopes: `access.read`, `access.manage` and, to destroy, `access.delete`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{Required: true},
			"slug": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "Unique in the tenant. Changing it replaces the application.",
				PlanModifiers:       []planmodifier.String{stringplanmodifier.RequiresReplace()},
			},
			"description": schema.StringAttribute{Optional: true},
			"icon_url": schema.StringAttribute{
				Optional:      true,
				PlanModifiers: []planmodifier.String{replaceWhenCleared()},
			},
			"type": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("bookmark"),
				MarkdownDescription: "`bookmark`, `saml` or `oidc`. Default `bookmark`.",
				Validators:          []validator.String{stringvalidator.OneOf("bookmark", "saml", "oidc")},
			},
			"launch_url": schema.StringAttribute{
				Optional:            true,
				MarkdownDescription: "Required unless `type` is `saml`.",
				PlanModifiers:       []planmodifier.String{replaceWhenCleared()},
			},
			"category": schema.StringAttribute{Optional: true},
			"visibility": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("assigned"),
				MarkdownDescription: "`assigned` or `hidden`. Default `assigned`.",
				Validators:          []validator.String{stringvalidator.OneOf("assigned", "hidden")},
			},
			"status": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("active"),
				MarkdownDescription: "`active` or `inactive`. Default `active`.",
				Validators:          []validator.String{stringvalidator.OneOf("active", "inactive")},
			},
			"catalog_key": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"created_at": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"saml": samlAttribute(),
			"oidc": oidcAttribute(),
		},
	}
}

func (r *applicationResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *applicationResource) ValidateConfig(ctx context.Context, req resource.ValidateConfigRequest, resp *resource.ValidateConfigResponse) {
	var cfg applicationModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() || cfg.Type.IsUnknown() || cfg.LaunchURL.IsUnknown() {
		return
	}
	if cfg.LaunchURL.IsNull() && cfg.Type.ValueString() != "saml" {
		resp.Diagnostics.AddAttributeError(path.Root("launch_url"), "Launch URL not set", "launch_url is required unless type is saml.")
	}
	kind := cfg.Type.ValueString()
	if kind == "" {
		kind = "bookmark"
	}
	if !cfg.SAML.IsNull() && !cfg.SAML.IsUnknown() && kind != "saml" {
		resp.Diagnostics.AddAttributeError(path.Root("saml"), "SAML settings on another type", "saml is set and type is "+kind+". Set type to saml.")
	}
	if !cfg.OIDC.IsNull() && !cfg.OIDC.IsUnknown() && kind != "oidc" {
		resp.Diagnostics.AddAttributeError(path.Root("oidc"), "OpenID Connect settings on another type", "oidc is set and type is "+kind+". Set type to oidc.")
	}
}

// ModifyPlan keeps the stored client secret unless client_secret_version
// changes or the settings are new.
func (r *applicationResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return
	}
	var plan applicationModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() || plan.OIDC.IsNull() || plan.OIDC.IsUnknown() {
		return
	}
	secret := types.StringUnknown()
	if !req.State.Raw.IsNull() {
		var state applicationModel
		resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
		if resp.Diagnostics.HasError() {
			return
		}
		if !state.OIDC.IsNull() {
			want := objectAs[oidcModel](ctx, plan.OIDC, &resp.Diagnostics)
			have := objectAs[oidcModel](ctx, state.OIDC, &resp.Diagnostics)
			if want.ClientSecretVersion.Equal(have.ClientSecretVersion) {
				secret = have.ClientSecret
			}
		}
	}
	resp.Diagnostics.Append(resp.Plan.SetAttribute(ctx, path.Root("oidc").AtName("client_secret"), secret)...)
}

// writeProtocols writes the SAML and OpenID Connect settings of the plan and
// records the application with them.
func (r *applicationResource) writeProtocols(ctx context.Context, out applicationModel, plan, prior applicationModel, state *tfsdk.State, diags *diag.Diagnostics) {
	id := out.ID.ValueString()
	out.SAML = r.writeSAML(ctx, id, plan.SAML, prior.SAML, diags)
	out.OIDC = r.writeOIDC(ctx, id, plan.OIDC, prior.OIDC, diags)
	// Recorded with errors too: what was written is in state.
	diags.Append(state.Set(ctx, out)...)
}

// writable is the body of fields both create and update take.
func (m applicationModel) writable() map[string]any {
	body := map[string]any{
		"name":        m.Name.ValueString(),
		"description": m.Description.ValueString(),
		"type":        m.Type.ValueString(),
		"category":    strPtr(m.Category),
		"visibility":  m.Visibility.ValueString(),
	}
	if v := strPtr(m.IconURL); v != nil {
		body["iconUrl"] = *v
	}
	if v := strPtr(m.LaunchURL); v != nil {
		body["launchUrl"] = *v
	}
	return body
}

func (r *applicationResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan applicationModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := plan.writable()
	body["slug"] = plan.Slug.ValueString()
	var out apiApplication
	if err := r.c.Do(ctx, http.MethodPost, "/applications", body, &out); err != nil {
		resp.Diagnostics.AddError("Application not created", err.Error())
		return
	}
	// Recorded before the status write: a failure there leaves an application
	// that state knows about.
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
	if plan.Status.ValueString() != out.Status {
		err := r.c.Do(ctx, http.MethodPut, "/applications/"+url.PathEscape(out.ID), map[string]any{"status": plan.Status.ValueString()}, &out)
		if err != nil {
			resp.Diagnostics.AddError("Application status not set", err.Error())
			return
		}
		resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
	}
	r.writeProtocols(ctx, out.model(), plan, out.model(), &resp.State, &resp.Diagnostics)
}

func (r *applicationResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state applicationModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out apiApplication
	err := r.c.Do(ctx, http.MethodGet, "/applications/"+url.PathEscape(state.ID.ValueString()), nil, &out)
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Application not read", err.Error())
		return
	}
	next := out.model()
	next.SAML, next.OIDC = r.readProtocol(ctx, out.ID, state, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, next)...)
}

func (r *applicationResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state applicationModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := plan.writable()
	body["status"] = plan.Status.ValueString()
	var out apiApplication
	if err := r.c.Do(ctx, http.MethodPut, "/applications/"+url.PathEscape(plan.ID.ValueString()), body, &out); err != nil {
		resp.Diagnostics.AddError("Application not updated", err.Error())
		return
	}
	r.writeProtocols(ctx, out.model(), plan, state, &resp.State, &resp.Diagnostics)
}

func (r *applicationResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state applicationModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{"confirm": state.Name.ValueString()}
	err := r.c.Do(ctx, http.MethodDelete, "/applications/"+url.PathEscape(state.ID.ValueString()), body, nil)
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Application not deleted", err.Error())
	}
}

func (r *applicationResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	id := req.ID
	if !isUUID(id) {
		var list struct {
			Applications []apiApplication `json:"applications"`
		}
		if err := r.c.Do(ctx, http.MethodGet, "/applications", nil, &list); err != nil {
			resp.Diagnostics.AddError("Application not found", err.Error())
			return
		}
		found := ""
		for _, a := range list.Applications {
			if a.Slug == id {
				found = a.ID
			}
		}
		if found == "" {
			resp.Diagnostics.AddError("Application not found", "No application has the slug \""+id+"\".")
			return
		}
		id = found
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
