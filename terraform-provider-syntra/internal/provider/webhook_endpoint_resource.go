package provider

import (
	"context"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/setdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type webhookEndpointResource struct{ c *client.Client }

type webhookEndpointModel struct {
	ID            types.String `tfsdk:"id"`
	Name          types.String `tfsdk:"name"`
	URL           types.String `tfsdk:"url"`
	Enabled       types.Bool   `tfsdk:"enabled"`
	Events        types.Set    `tfsdk:"events"`
	Secret        types.String `tfsdk:"secret"`
	SecretVersion types.Int64  `tfsdk:"secret_version"`
}

type apiWebhookEndpoint struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	URL     string   `json:"url"`
	Enabled bool     `json:"enabled"`
	Events  []string `json:"events"`
}

type apiWebhookWithSecret struct {
	Endpoint apiWebhookEndpoint `json:"endpoint"`
	Secret   string             `json:"secret"`
}

// model keeps secret and secret_version from prev: the API never reads them back.
func (w apiWebhookEndpoint) model(ctx context.Context, prev webhookEndpointModel, diags *diag.Diagnostics) webhookEndpointModel {
	events, d := types.SetValueFrom(ctx, types.StringType, append([]string{}, w.Events...))
	diags.Append(d...)
	return webhookEndpointModel{
		ID:            types.StringValue(w.ID),
		Name:          types.StringValue(w.Name),
		URL:           types.StringValue(w.URL),
		Enabled:       types.BoolValue(w.Enabled),
		Events:        events,
		Secret:        prev.Secret,
		SecretVersion: prev.SecretVersion,
	}
}

func newWebhookEndpointResource() resource.Resource { return &webhookEndpointResource{} }

func (r *webhookEndpointResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_webhook_endpoint"
}

func (r *webhookEndpointResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "A webhook endpoint. When Change control holds the write, the apply waits for a second administrator up to the provider's `approval_timeout`. Token scope: `tenant.manage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"name": schema.StringAttribute{Required: true, MarkdownDescription: "Unique in the tenant."},
			"url":  schema.StringAttribute{Required: true},
			"enabled": schema.BoolAttribute{
				Optional: true,
				Computed: true,
				Default:  booldefault.StaticBool(true),
			},
			"events": schema.SetAttribute{
				ElementType:         types.StringType,
				Optional:            true,
				Computed:            true,
				Default:             setdefault.StaticValue(types.SetValueMust(types.StringType, []attr.Value{})),
				MarkdownDescription: "The events delivered. Empty delivers every event.",
			},
			"secret": schema.StringAttribute{
				Computed:            true,
				Sensitive:           true,
				MarkdownDescription: "The signing secret. Null when the endpoint was imported or its creation was held for approval: the secret went to the approver. Change `secret_version` to get a new one.",
			},
			"secret_version": schema.Int64Attribute{
				Optional:            true,
				MarkdownDescription: "Change this number to rotate the signing secret.",
			},
		},
	}
}

func (r *webhookEndpointResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

// ModifyPlan keeps the stored secret unless secret_version changes.
func (r *webhookEndpointResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.State.Raw.IsNull() || req.Plan.Raw.IsNull() {
		return
	}
	var state, plan webhookEndpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if plan.SecretVersion.Equal(state.SecretVersion) {
		resp.Diagnostics.Append(resp.Plan.SetAttribute(ctx, path.Root("secret"), state.Secret)...)
	}
}

func webhookBody(ctx context.Context, m webhookEndpointModel, diags *diag.Diagnostics) map[string]any {
	events := []string{}
	diags.Append(m.Events.ElementsAs(ctx, &events, false)...)
	return map[string]any{
		"name":    m.Name.ValueString(),
		"url":     m.URL.ValueString(),
		"enabled": m.Enabled.ValueBool(),
		"events":  events,
	}
}

func (r *webhookEndpointResource) get(ctx context.Context, id string) (apiWebhookEndpoint, error) {
	var out apiWebhookEndpoint
	return out, r.c.Do(ctx, http.MethodGet, "/webhooks/"+url.PathEscape(id), nil, &out)
}

func (r *webhookEndpointResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan webhookEndpointModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	body := webhookBody(ctx, plan, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	var created apiWebhookWithSecret
	held, err := r.c.DoHeldable(ctx, http.MethodPost, "/webhooks", body, &created)
	if err != nil {
		resp.Diagnostics.AddError("Webhook endpoint not created", err.Error())
		return
	}
	endpoint := created.Endpoint
	plan.Secret = types.StringValue(created.Secret)
	if held != nil {
		id, err := r.c.WaitForChange(ctx, held.ChangeRequestID)
		if err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not created", err.Error()+". Once it is approved, import the endpoint by name.")
			return
		}
		if endpoint, err = r.get(ctx, id); err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not read", err.Error())
			return
		}
		// The secret went to the approver.
		plan.Secret = types.StringNull()
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, endpoint.model(ctx, plan, &resp.Diagnostics))...)
}

func (r *webhookEndpointResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state webhookEndpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	out, err := r.get(ctx, state.ID.ValueString())
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Webhook endpoint not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(ctx, state, &resp.Diagnostics))...)
}

func (r *webhookEndpointResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state webhookEndpointModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	body := webhookBody(ctx, plan, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	id := state.ID.ValueString()
	next := state
	next.SecretVersion = plan.SecretVersion

	if !plan.SecretVersion.Equal(state.SecretVersion) {
		var rotated apiWebhookWithSecret
		if err := r.c.Do(ctx, http.MethodPost, "/webhooks/"+url.PathEscape(id)+"/secret", nil, &rotated); err != nil {
			resp.Diagnostics.AddError("Webhook secret not rotated", err.Error())
			return
		}
		next.Secret = types.StringValue(rotated.Secret)
		// Recorded now: the secret is returned once.
		resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("secret"), next.Secret)...)
		resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("secret_version"), next.SecretVersion)...)
	}

	var out apiWebhookEndpoint
	held, err := r.c.DoHeldable(ctx, http.MethodPut, "/webhooks/"+url.PathEscape(id), body, &out)
	if err == nil && held != nil {
		if _, err = r.c.WaitForChange(ctx, held.ChangeRequestID); err == nil {
			out, err = r.get(ctx, id)
		}
	}
	if err != nil {
		resp.Diagnostics.AddError("Webhook endpoint not updated", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(ctx, next, &resp.Diagnostics))...)
}

func (r *webhookEndpointResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state webhookEndpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.c.Do(ctx, http.MethodDelete, "/webhooks/"+url.PathEscape(state.ID.ValueString()), nil, nil)
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Webhook endpoint not deleted", err.Error())
	}
}

func (r *webhookEndpointResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	id := req.ID
	if !isUUID(id) {
		var list struct {
			Endpoints []apiWebhookEndpoint `json:"endpoints"`
		}
		if err := r.c.Do(ctx, http.MethodGet, "/webhooks", nil, &list); err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not found", err.Error())
			return
		}
		found := ""
		for _, e := range list.Endpoints {
			if e.Name == id {
				found = e.ID
			}
		}
		if found == "" {
			resp.Diagnostics.AddError("Webhook endpoint not found", "No webhook endpoint is named \""+id+"\".")
			return
		}
		id = found
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
