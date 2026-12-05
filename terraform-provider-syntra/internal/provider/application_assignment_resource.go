package provider

import (
	"context"
	"net/http"
	"net/url"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type applicationAssignmentResource struct{ c *client.Client }

type applicationAssignmentModel struct {
	ID            types.String `tfsdk:"id"`
	ApplicationID types.String `tfsdk:"application_id"`
	SubjectType   types.String `tfsdk:"subject_type"`
	SubjectID     types.String `tfsdk:"subject_id"`
	SubjectName   types.String `tfsdk:"subject_name"`
}

type apiAssignment struct {
	ID            string  `json:"id"`
	ApplicationID string  `json:"applicationId"`
	SubjectType   string  `json:"subjectType"`
	UserID        *string `json:"userId"`
	GroupID       *string `json:"groupId"`
	OrgUnitID     *string `json:"orgUnitId"`
	Name          *string `json:"name"`
}

func (a apiAssignment) model() applicationAssignmentModel {
	subject := a.UserID
	switch a.SubjectType {
	case "group":
		subject = a.GroupID
	case "orgUnit":
		subject = a.OrgUnitID
	}
	return applicationAssignmentModel{
		ID:            types.StringValue(a.ID),
		ApplicationID: types.StringValue(a.ApplicationID),
		SubjectType:   types.StringValue(a.SubjectType),
		SubjectID:     optString(subject),
		SubjectName:   optString(a.Name),
	}
}

func newApplicationAssignmentResource() resource.Resource { return &applicationAssignmentResource{} }

func (r *applicationAssignmentResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_application_assignment"
}

func (r *applicationAssignmentResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	replace := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	resp.Schema = schema.Schema{
		MarkdownDescription: "Assigns an application to an account, a group or an org unit. Import as `<application_id>/<id>`. Token scopes: `access.read`, `access.manage`.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
			"application_id": schema.StringAttribute{Required: true, PlanModifiers: replace},
			"subject_type": schema.StringAttribute{
				Required:            true,
				MarkdownDescription: "`user`, `group` or `orgUnit`.",
				PlanModifiers:       replace,
				Validators:          []validator.String{stringvalidator.OneOf("user", "group", "orgUnit")},
			},
			"subject_id": schema.StringAttribute{Required: true, PlanModifiers: replace},
			"subject_name": schema.StringAttribute{
				Computed:      true,
				PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
			},
		},
	}
}

func (r *applicationAssignmentResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func assignmentPath(applicationID, id string) string {
	p := "/applications/" + url.PathEscape(applicationID) + "/assignments"
	if id != "" {
		p += "/" + url.PathEscape(id)
	}
	return p
}

func (r *applicationAssignmentResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan applicationAssignmentModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	appID := plan.ApplicationID.ValueString()
	body := map[string]any{"type": plan.SubjectType.ValueString(), "id": plan.SubjectID.ValueString()}
	var created apiAssignment
	if err := r.c.Do(ctx, http.MethodPost, assignmentPath(appID, ""), body, &created); err != nil {
		resp.Diagnostics.AddError("Application not assigned", err.Error())
		return
	}
	// The create answer has no name; the read does.
	var out apiAssignment
	if err := r.c.Do(ctx, http.MethodGet, assignmentPath(appID, created.ID), nil, &out); err != nil {
		resp.Diagnostics.AddError("Assignment not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

func (r *applicationAssignmentResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state applicationAssignmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var out apiAssignment
	err := r.c.Do(ctx, http.MethodGet, assignmentPath(state.ApplicationID.ValueString(), state.ID.ValueString()), nil, &out)
	if client.IsNotFound(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		resp.Diagnostics.AddError("Assignment not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model())...)
}

// Update is never called: every attribute replaces the resource.
func (r *applicationAssignmentResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan applicationAssignmentModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *applicationAssignmentResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state applicationAssignmentModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	err := r.c.Do(ctx, http.MethodDelete, assignmentPath(state.ApplicationID.ValueString(), state.ID.ValueString()), nil, nil)
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Assignment not removed", err.Error())
	}
}

func (r *applicationAssignmentResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	appID, id, ok := splitID(req.ID)
	if !ok {
		resp.Diagnostics.AddError("Import id not valid", "Use <application_id>/<id>.")
		return
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("application_id"), appID)...)
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
