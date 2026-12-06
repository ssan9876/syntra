package provider

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"reflect"
	"sort"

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
	ID              types.String `tfsdk:"id"`
	Name            types.String `tfsdk:"name"`
	URL             types.String `tfsdk:"url"`
	Enabled         types.Bool   `tfsdk:"enabled"`
	Events          types.Set    `tfsdk:"events"`
	Secret          types.String `tfsdk:"secret"`
	SecretVersion   types.Int64  `tfsdk:"secret_version"`
	ChangeRequestID types.String `tfsdk:"change_request_id"`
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

// model keeps secret, secret_version and change_request_id from prev: the API
// never reads them back.
func (w apiWebhookEndpoint) model(ctx context.Context, prev webhookEndpointModel, diags *diag.Diagnostics) webhookEndpointModel {
	events, d := types.SetValueFrom(ctx, types.StringType, append([]string{}, w.Events...))
	diags.Append(d...)
	return webhookEndpointModel{
		ID:              types.StringValue(w.ID),
		Name:            types.StringValue(w.Name),
		URL:             types.StringValue(w.URL),
		Enabled:         types.BoolValue(w.Enabled),
		Events:          events,
		Secret:          prev.Secret,
		SecretVersion:   prev.SecretVersion,
		ChangeRequestID: prev.ChangeRequestID,
	}
}

// same reports whether the endpoint already has the settings in body.
func (w apiWebhookEndpoint) same(body map[string]any) bool {
	have := append([]string{}, w.Events...)
	want := append([]string{}, body["events"].([]string)...)
	sort.Strings(have)
	sort.Strings(want)
	return w.Name == body["name"] && w.URL == body["url"] && w.Enabled == body["enabled"] && reflect.DeepEqual(have, want)
}

func newWebhookEndpointResource() resource.Resource { return &webhookEndpointResource{} }

func (r *webhookEndpointResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_webhook_endpoint"
}

func (r *webhookEndpointResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "A webhook endpoint. When Change control holds the write, the apply waits for a second administrator up to the provider's `approval_timeout`; after that the change request is kept in `change_request_id` and the next apply follows it. Token scope: `tenant.manage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:            true,
				MarkdownDescription: "Null while the create waits for approval.",
				PlanModifiers:       []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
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
			"change_request_id": schema.StringAttribute{
				Computed:            true,
				MarkdownDescription: "The change request a held create or update is waiting on. Null when nothing is waiting.",
			},
		},
	}
}

func (r *webhookEndpointResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

// ModifyPlan keeps the stored secret unless secret_version changes, and plans
// a change while a change request is waiting: the next apply follows it.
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
	if state.ChangeRequestID.IsNull() {
		resp.Diagnostics.Append(resp.Plan.SetAttribute(ctx, path.Root("change_request_id"), types.StringNull())...)
		return
	}
	resp.Diagnostics.Append(resp.Plan.SetAttribute(ctx, path.Root("change_request_id"), types.StringUnknown())...)
	if state.ID.IsNull() {
		resp.Diagnostics.Append(resp.Plan.SetAttribute(ctx, path.Root("id"), types.StringUnknown())...)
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

// stillPending reports whether err is a held change that was not decided
// before approval_timeout.
func stillPending(err error) bool {
	var held *client.ErrHeld
	return errors.As(err, &held) && held.Status == "pending"
}

// undecided reports whether a wait for a held change ended with no decision
// known: still pending at approval_timeout, or the request was not read.
func undecided(err error) bool {
	var held *client.ErrHeld
	return err != nil && (!errors.As(err, &held) || held.Status == "pending")
}

// changeRequestNotRead names the change request state follows and the
// endpoint it is for.
func changeRequestNotRead(diags *diag.Diagnostics, state webhookEndpointModel, err error) {
	detail := err.Error()
	if client.IsNotFound(err) {
		detail = fmt.Sprintf("Change request %s for webhook endpoint %q was not found. Use a token of the account that requested it, or run terraform state rm on the endpoint and import it by name.",
			state.ChangeRequestID.ValueString(), state.Name.ValueString())
	}
	diags.AddError("Change request not read", detail)
}

func (r *webhookEndpointResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan webhookEndpointModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	body := webhookBody(ctx, plan, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	plan.ChangeRequestID = types.StringNull()
	var created apiWebhookWithSecret
	held, err := r.c.DoHeldable(ctx, http.MethodPost, "/webhooks", body, &created)
	if err != nil {
		resp.Diagnostics.AddError("Webhook endpoint not created", err.Error())
		return
	}
	endpoint := created.Endpoint
	plan.Secret = types.StringValue(created.Secret)
	if held != nil {
		// The secret goes to the approver.
		plan.Secret = types.StringNull()
		id, err := r.c.WaitForChange(ctx, held.ChangeRequestID)
		if undecided(err) {
			// Terraform keeps nothing of a failed create, and the next apply
			// would send a second request. The request is recorded and the
			// apply ends with a warning.
			plan.ID = types.StringNull()
			plan.ChangeRequestID = types.StringValue(held.ChangeRequestID)
			resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
			if stillPending(err) {
				resp.Diagnostics.AddWarning("Webhook endpoint waiting for approval", fmt.Sprintf(
					"Change request %s for webhook endpoint %q is pending: %s. Apply again after it is approved.",
					held.ChangeRequestID, plan.Name.ValueString(), r.c.Link(held.ChangeRequestID)))
			} else {
				resp.Diagnostics.AddWarning("Change request not read", fmt.Sprintf(
					"Change request %s for webhook endpoint %q was not read: %s. The next apply reads it again.",
					held.ChangeRequestID, plan.Name.ValueString(), err.Error()))
			}
			return
		}
		if err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not created", err.Error())
			return
		}
		if endpoint, err = r.get(ctx, id); err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not read", err.Error())
			return
		}
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, endpoint.model(ctx, plan, &resp.Diagnostics))...)
}

func (r *webhookEndpointResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state webhookEndpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if !state.ChangeRequestID.IsNull() {
		id := state.ChangeRequestID.ValueString()
		cr, err := r.c.ChangeRequest(ctx, id)
		if err != nil {
			changeRequestNotRead(&resp.Diagnostics, state, err)
			return
		}
		created := state.ID.IsNull()
		switch {
		case cr.Status == "pending" && created:
			// Nothing to read yet.
			return
		case cr.Status == "pending":
		case cr.Status == "applied" && created:
			if cr.ObjectID == nil || *cr.ObjectID == "" {
				resp.Diagnostics.AddError("Webhook endpoint not read", fmt.Sprintf("change request %s was applied without an object id", id))
				return
			}
			state.ID = types.StringValue(*cr.ObjectID)
			state.ChangeRequestID = types.StringNull()
		case created:
			resp.Diagnostics.AddWarning("Webhook endpoint not created", fmt.Sprintf(
				"Change request %s for webhook endpoint %q was %s. The next apply sends a new request.",
				id, state.Name.ValueString(), cr.Status))
			resp.State.RemoveResource(ctx)
			return
		default:
			state.ChangeRequestID = types.StringNull()
		}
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

	// A change request an earlier apply left waiting is followed first.
	resumed := !state.ChangeRequestID.IsNull()
	if resumed {
		created := state.ID.IsNull()
		objectID, err := r.c.WaitForChange(ctx, state.ChangeRequestID.ValueString())
		var held *client.ErrHeld
		switch {
		case err == nil:
			id = objectID
		case !created && errors.As(err, &held) && held.Status != "pending":
			// The held update was not applied. This apply sends it again.
		case created && stillPending(err):
			resp.Diagnostics.AddError("Webhook endpoint not created", err.Error()+". Apply again after it is approved.")
			return
		case created && errors.As(err, &held):
			resp.Diagnostics.AddError("Webhook endpoint not created", err.Error()+". Apply again to send a new request.")
			return
		case stillPending(err):
			resp.Diagnostics.AddError("Webhook endpoint not updated", err.Error()+". Apply again after it is approved.")
			return
		default:
			changeRequestNotRead(&resp.Diagnostics, state, err)
			return
		}
		next.ID = types.StringValue(id)
		next.ChangeRequestID = types.StringNull()
		// Recorded now: a failure below leaves an endpoint that state knows.
		resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), next.ID)...)
		resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("change_request_id"), next.ChangeRequestID)...)
	}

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

	if resumed {
		current, err := r.get(ctx, id)
		if err != nil {
			resp.Diagnostics.AddError("Webhook endpoint not read", err.Error())
			return
		}
		if current.same(body) {
			resp.Diagnostics.Append(resp.State.Set(ctx, current.model(ctx, next, &resp.Diagnostics))...)
			return
		}
	}

	var out apiWebhookEndpoint
	held, err := r.c.DoHeldable(ctx, http.MethodPut, "/webhooks/"+url.PathEscape(id), body, &out)
	if err == nil && held != nil {
		_, err = r.c.WaitForChange(ctx, held.ChangeRequestID)
		if undecided(err) {
			// A failed update keeps its state: the next apply follows this request.
			resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("change_request_id"), held.ChangeRequestID)...)
			then := ". Apply again after it is approved."
			if !stillPending(err) {
				then = ". The next apply reads change request " + held.ChangeRequestID + " again."
			}
			resp.Diagnostics.AddError("Webhook endpoint not updated", err.Error()+then)
			return
		}
		if err == nil {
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
	id := state.ID.ValueString()
	if state.ID.IsNull() {
		// The create is still a change request, or was one.
		crID := state.ChangeRequestID.ValueString()
		cr, err := r.c.ChangeRequest(ctx, crID)
		if err != nil {
			changeRequestNotRead(&resp.Diagnostics, state, err)
			return
		}
		switch cr.Status {
		case "pending":
			resp.Diagnostics.AddError("Webhook endpoint not deleted", fmt.Sprintf(
				"Change request %s for webhook endpoint %q is pending: %s. Withdraw it in the console, then destroy again.",
				crID, state.Name.ValueString(), r.c.Link(crID)))
			return
		case "applied":
			if cr.ObjectID == nil || *cr.ObjectID == "" {
				resp.Diagnostics.AddError("Webhook endpoint not deleted", fmt.Sprintf("change request %s was applied without an object id", crID))
				return
			}
			id = *cr.ObjectID
		default:
			return
		}
	}
	err := r.c.Do(ctx, http.MethodDelete, "/webhooks/"+url.PathEscape(id), nil, nil)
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
