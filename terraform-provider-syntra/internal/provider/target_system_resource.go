package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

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
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type targetSystemResource struct{ c *client.Client }

type targetSystemModel struct {
	ID                      types.String         `tfsdk:"id"`
	Name                    types.String         `tfsdk:"name"`
	Type                    types.String         `tfsdk:"type"`
	Config                  jsontypes.Normalized `tfsdk:"config"`
	BindPassword            types.String         `tfsdk:"bind_password"`
	PairedDirectorySourceID types.String         `tfsdk:"paired_directory_source_id"`
	Schedule                types.String         `tfsdk:"schedule"`
	AutoApply               types.Bool           `tfsdk:"auto_apply"`
	AutoConfirmRenames      types.Bool           `tfsdk:"auto_confirm_renames"`
	Enabled                 types.Bool           `tfsdk:"enabled"`
	EnforcementMode         types.String         `tfsdk:"enforcement_mode"`
	MirrorOrgUnits          types.Bool           `tfsdk:"mirror_org_units"`
	OrgUnitRootDN           types.String         `tfsdk:"org_unit_root_dn"`
	SyncPassword            types.Bool           `tfsdk:"sync_password"`
	RenameEnabled           types.Bool           `tfsdk:"rename_enabled"`
	MaintenanceWindow       types.Object         `tfsdk:"maintenance_window"`
	ForceDestroy            types.Bool           `tfsdk:"force_destroy"`

	PreHireDays                          types.Int64 `tfsdk:"pre_hire_days"`
	MaxAttempts                          types.Int64 `tfsdk:"max_attempts"`
	EntitlementRevocationDelayDays       types.Int64 `tfsdk:"entitlement_revocation_delay_days"`
	DisableGraceDays                     types.Int64 `tfsdk:"disable_grace_days"`
	ArchiveAfterDays                     types.Int64 `tfsdk:"archive_after_days"`
	DeleteAfterDays                      types.Int64 `tfsdk:"delete_after_days"`
	ReenableWithoutConfirmationDays      types.Int64 `tfsdk:"reenable_without_confirmation_days"`
	CreateAccountThresholdPercent        types.Int64 `tfsdk:"create_account_threshold_percent"`
	DisableAccountThresholdPercent       types.Int64 `tfsdk:"disable_account_threshold_percent"`
	ArchiveAccountThresholdPercent       types.Int64 `tfsdk:"archive_account_threshold_percent"`
	DeleteAccountThresholdPercent        types.Int64 `tfsdk:"delete_account_threshold_percent"`
	RevokeEntitlementThresholdPercent    types.Int64 `tfsdk:"revoke_entitlement_threshold_percent"`
	DeactivateSyntraUserThresholdPercent types.Int64 `tfsdk:"deactivate_syntra_user_threshold_percent"`
	PerEntitlementThresholdPercent       types.Int64 `tfsdk:"per_entitlement_threshold_percent"`
	PersonPopulationDropPercent          types.Int64 `tfsdk:"person_population_drop_percent"`
	MaxContainerCreatesPerRun            types.Int64 `tfsdk:"max_container_creates_per_run"`
}

type maintenanceWindowModel struct {
	Enabled         types.Bool  `tfsdk:"enabled"`
	Days            types.Set   `tfsdk:"days"`
	StartMinute     types.Int64 `tfsdk:"start_minute"`
	DurationMinutes types.Int64 `tfsdk:"duration_minutes"`
}

var maintenanceWindowTypes = map[string]attr.Type{
	"enabled":          types.BoolType,
	"days":             types.SetType{ElemType: types.Int64Type},
	"start_minute":     types.Int64Type,
	"duration_minutes": types.Int64Type,
}

// never is how a nullable day count reads and is written: the API's null.
const never = -1

// targetNumber is one whole-number setting. The update takes it under group
// (`ladder`, `thresholds` or the top level); the read returns it at the top
// level.
type targetNumber struct {
	attr, field, group string
	min, max           int64
	nullable           bool
	about              string
	value              func(*targetSystemModel) *types.Int64
}

var targetNumbers = []targetNumber{
	{"pre_hire_days", "preHireDays", "", 0, 365, false, "Days before the start date an account is created.", func(m *targetSystemModel) *types.Int64 { return &m.PreHireDays }},
	{"max_attempts", "maxAttempts", "", 1, 10, false, "Tries per action in a run.", func(m *targetSystemModel) *types.Int64 { return &m.MaxAttempts }},
	{"entitlement_revocation_delay_days", "entitlementRevocationDelayDays", "ladder", 0, 3650, false, "", func(m *targetSystemModel) *types.Int64 { return &m.EntitlementRevocationDelayDays }},
	{"disable_grace_days", "disableGraceDays", "ladder", 0, 3650, false, "", func(m *targetSystemModel) *types.Int64 { return &m.DisableGraceDays }},
	{"archive_after_days", "archiveAfterDays", "ladder", 0, 3650, true, "", func(m *targetSystemModel) *types.Int64 { return &m.ArchiveAfterDays }},
	{"delete_after_days", "deleteAfterDays", "ladder", 0, 3650, true, "Active Directory and Entra ID only.", func(m *targetSystemModel) *types.Int64 { return &m.DeleteAfterDays }},
	{"reenable_without_confirmation_days", "reenableWithoutConfirmationDays", "ladder", 0, 3650, false, "", func(m *targetSystemModel) *types.Int64 { return &m.ReenableWithoutConfirmationDays }},
	{"create_account_threshold_percent", "createAccountThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.CreateAccountThresholdPercent }},
	{"disable_account_threshold_percent", "disableAccountThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.DisableAccountThresholdPercent }},
	{"archive_account_threshold_percent", "archiveAccountThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.ArchiveAccountThresholdPercent }},
	{"delete_account_threshold_percent", "deleteAccountThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.DeleteAccountThresholdPercent }},
	{"revoke_entitlement_threshold_percent", "revokeEntitlementThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.RevokeEntitlementThresholdPercent }},
	{"deactivate_syntra_user_threshold_percent", "deactivateSyntraUserThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.DeactivateSyntraUserThresholdPercent }},
	{"per_entitlement_threshold_percent", "perEntitlementThresholdPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.PerEntitlementThresholdPercent }},
	{"person_population_drop_percent", "personPopulationDropPercent", "thresholds", 0, 100, false, "", func(m *targetSystemModel) *types.Int64 { return &m.PersonPopulationDropPercent }},
	{"max_container_creates_per_run", "maxContainerCreatesPerRun", "thresholds", 0, 1000, false, "A count, not a share.", func(m *targetSystemModel) *types.Int64 { return &m.MaxContainerCreatesPerRun }},
}

type apiTargetSystem struct {
	ID                               string          `json:"id"`
	Name                             string          `json:"name"`
	Type                             string          `json:"type"`
	Config                           json.RawMessage `json:"config"`
	PairedDirectorySourceID          *string         `json:"pairedDirectorySourceId"`
	Schedule                         *string         `json:"schedule"`
	AutoApply                        bool            `json:"autoApply"`
	AutoConfirmRenames               bool            `json:"autoConfirmRenames"`
	Enabled                          bool            `json:"enabled"`
	EnforcementMode                  string          `json:"enforcementMode"`
	MirrorOrgUnits                   bool            `json:"mirrorOrgUnits"`
	OrgUnitRootDN                    *string         `json:"orgUnitRootDn"`
	SyncPassword                     bool            `json:"syncPassword"`
	RenameEnabled                    bool            `json:"renameEnabled"`
	MaintenanceWindowEnabled         bool            `json:"maintenanceWindowEnabled"`
	MaintenanceWindowDays            []int64         `json:"maintenanceWindowDays"`
	MaintenanceWindowStartMinute     *int64          `json:"maintenanceWindowStartMinute"`
	MaintenanceWindowDurationMinutes *int64          `json:"maintenanceWindowDurationMinutes"`
	// numbers holds the settings in targetNumbers, by field.
	numbers map[string]*int64
}

// model keeps from prev what the API does not read back: bind_password and
// force_destroy. It keeps prev's config while the API's config still has
// every member of it: the API fills in the connector's defaults.
func (t apiTargetSystem) model(prev targetSystemModel, diags *diag.Diagnostics) targetSystemModel {
	config := jsontypes.NewNormalizedValue(string(t.Config))
	if !prev.Config.IsNull() && !prev.Config.IsUnknown() && jsonTextSubset(prev.Config.ValueString(), string(t.Config)) {
		config = prev.Config
	}
	// A window that is off reads as none, unless the configuration states one.
	window := types.ObjectNull(maintenanceWindowTypes)
	if t.MaintenanceWindowEnabled || (len(t.MaintenanceWindowDays) > 0 && !prev.MaintenanceWindow.IsNull() && !prev.MaintenanceWindow.IsUnknown()) {
		days := []attr.Value{}
		for _, d := range t.MaintenanceWindowDays {
			days = append(days, types.Int64Value(d))
		}
		set, d := types.SetValue(types.Int64Type, days)
		diags.Append(d...)
		window, d = types.ObjectValue(maintenanceWindowTypes, map[string]attr.Value{
			"enabled":          types.BoolValue(t.MaintenanceWindowEnabled),
			"days":             set,
			"start_minute":     optInt(t.MaintenanceWindowStartMinute),
			"duration_minutes": optInt(t.MaintenanceWindowDurationMinutes),
		})
		diags.Append(d...)
	}
	m := targetSystemModel{
		ID:                      types.StringValue(t.ID),
		Name:                    types.StringValue(t.Name),
		Type:                    types.StringValue(t.Type),
		Config:                  config,
		BindPassword:            prev.BindPassword,
		PairedDirectorySourceID: optString(t.PairedDirectorySourceID),
		Schedule:                optString(t.Schedule),
		AutoApply:               types.BoolValue(t.AutoApply),
		AutoConfirmRenames:      types.BoolValue(t.AutoConfirmRenames),
		Enabled:                 types.BoolValue(t.Enabled),
		EnforcementMode:         types.StringValue(t.EnforcementMode),
		MirrorOrgUnits:          types.BoolValue(t.MirrorOrgUnits),
		OrgUnitRootDN:           optString(t.OrgUnitRootDN),
		SyncPassword:            types.BoolValue(t.SyncPassword),
		RenameEnabled:           types.BoolValue(t.RenameEnabled),
		MaintenanceWindow:       window,
		ForceDestroy:            prev.ForceDestroy,
	}
	for _, n := range targetNumbers {
		v, ok := t.numbers[n.field]
		switch {
		case ok && v != nil:
			*n.value(&m) = types.Int64Value(*v)
		case ok && n.nullable:
			*n.value(&m) = types.Int64Value(never)
		default:
			diags.AddError("Target system not read", fmt.Sprintf("GET /targets/%s failed: answer has no %q", t.ID, n.field))
		}
	}
	return m
}

func newTargetSystemResource() resource.Resource { return &targetSystemResource{} }

func (r *targetSystemResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_target_system"
}

func (r *targetSystemResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	serverBool := func(about string) schema.BoolAttribute {
		return schema.BoolAttribute{
			Optional:            true,
			Computed:            true,
			MarkdownDescription: about,
			PlanModifiers:       []planmodifier.Bool{boolplanmodifier.UseStateForUnknown()},
		}
	}
	attributes := map[string]schema.Attribute{
		"id": schema.StringAttribute{
			Computed:      true,
			PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()},
		},
		"name": schema.StringAttribute{Required: true, MarkdownDescription: "Unique in the tenant."},
		"type": schema.StringAttribute{
			Required:            true,
			MarkdownDescription: "`activeDirectory`, `scim2`, `httpJson`, `entraId` or `remote`. Changing it replaces the target.",
			PlanModifiers:       []planmodifier.String{stringplanmodifier.RequiresReplace()},
			Validators:          []validator.String{stringvalidator.OneOf("activeDirectory", "scim2", "httpJson", "entraId", "remote")},
		},
		"config": schema.StringAttribute{
			Required:            true,
			CustomType:          jsontypes.NormalizedType{},
			MarkdownDescription: "The connector's settings, as JSON. Each update replaces them whole. Settings left out take the connector's defaults and are not compared.",
		},
		"bind_password": schema.StringAttribute{
			Required:            true,
			Sensitive:           true,
			MarkdownDescription: "The credential the connector signs in with. Never read back. Sent on create and when it changes; after an import the next apply sends it.",
		},
		"paired_directory_source_id": schema.StringAttribute{Optional: true},
		"schedule": schema.StringAttribute{
			Optional:            true,
			MarkdownDescription: "A cron expression. Left out, runs start by hand only.",
		},
		"auto_apply":           schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false)},
		"auto_confirm_renames": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false)},
		"enabled":              schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true)},
		"enforcement_mode": schema.StringAttribute{
			Optional:            true,
			Computed:            true,
			Default:             stringdefault.StaticString("additive"),
			MarkdownDescription: "`additive` or `authoritative`. Default `additive`.",
			Validators:          []validator.String{stringvalidator.OneOf("additive", "authoritative")},
		},
		"mirror_org_units": serverBool("Mirror the org-unit tree as OUs. Targets that place accounts in containers only."),
		"org_unit_root_dn": schema.StringAttribute{
			Optional:            true,
			MarkdownDescription: "Where the mirrored tree hangs. Left out, the target's base DN.",
		},
		"sync_password":  serverBool("Push a person's new Syntra password to their account. Active Directory and Entra ID only."),
		"rename_enabled": serverBool(""),
		"maintenance_window": schema.SingleNestedAttribute{
			Optional:            true,
			MarkdownDescription: "When runs may write. Removing it turns the window off.",
			Attributes: map[string]schema.Attribute{
				"enabled": schema.BoolAttribute{Required: true},
				"days": schema.SetAttribute{
					Required:            true,
					ElementType:         types.Int64Type,
					MarkdownDescription: "Days of the week, `0` (Sunday) to `6`. At least one.",
					Validators: []validator.Set{
						setvalidator.SizeAtLeast(1),
						setvalidator.ValueInt64sAre(int64validator.Between(0, 6)),
					},
				},
				"start_minute": schema.Int64Attribute{
					Required:            true,
					MarkdownDescription: "Minutes after midnight, `0` to `1439`.",
					Validators:          []validator.Int64{int64validator.Between(0, 1439)},
				},
				"duration_minutes": schema.Int64Attribute{
					Required:   true,
					Validators: []validator.Int64{int64validator.Between(1, 1440)},
				},
			},
		},
		"force_destroy": schema.BoolAttribute{
			Optional:            true,
			MarkdownDescription: "Destroy the target while Syntra still has accounts, rules or entitlements for it. Syntra's records of them are removed; the accounts are not changed. Provider setting; not sent to the API.",
		},
	}
	for _, n := range targetNumbers {
		about := fmt.Sprintf("%s `%d` to `%d`.", n.about, n.min, n.max)
		low := n.min
		if n.nullable {
			about = fmt.Sprintf("%s `%d` to `%d`, or `%d` for never.", n.about, n.min, n.max, never)
			low = never
		}
		attributes[n.attr] = schema.Int64Attribute{
			Optional:            true,
			Computed:            true,
			MarkdownDescription: strings.TrimSpace(about + " Left out, the API's value is kept."),
			PlanModifiers:       []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			Validators:          []validator.Int64{int64validator.Between(low, n.max)},
		}
	}
	resp.Schema = schema.Schema{
		MarkdownDescription: "A target system that Syntra provisions accounts in. Token scopes: `provision.read`, `provision.manage`.",
		Attributes:          attributes,
	}
}

func (r *targetSystemResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *targetSystemResource) get(ctx context.Context, id string) (apiTargetSystem, error) {
	var raw json.RawMessage
	var out apiTargetSystem
	path := "/targets/" + url.PathEscape(id)
	if err := r.c.Do(ctx, http.MethodGet, path, nil, &raw); err != nil {
		return out, err
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return out, fmt.Errorf("GET %s failed: answer is not the expected JSON: %w", path, err)
	}
	// Decoded a second time for the numbers: a null and a missing member differ.
	var members map[string]json.RawMessage
	_ = json.Unmarshal(raw, &members)
	out.numbers = map[string]*int64{}
	for _, n := range targetNumbers {
		var v *int64
		if member, ok := members[n.field]; ok && json.Unmarshal(member, &v) == nil {
			out.numbers[n.field] = v
		}
	}
	return out, nil
}

// changes is the update body that takes base to plan. Values the plan does
// not know are left out: the API keeps or sets them.
func (plan targetSystemModel) changes(ctx context.Context, base targetSystemModel, diags *diag.Diagnostics) map[string]any {
	body := map[string]any{}
	differs := func(want, have attr.Value) bool { return !want.IsUnknown() && !want.Equal(have) }
	if differs(plan.Name, base.Name) {
		body["name"] = plan.Name.ValueString()
	}
	if differs(plan.Config, base.Config) {
		body["config"] = json.RawMessage(plan.Config.ValueString())
	}
	if differs(plan.BindPassword, base.BindPassword) {
		body["bindPassword"] = plan.BindPassword.ValueString()
	}
	if differs(plan.PairedDirectorySourceID, base.PairedDirectorySourceID) {
		body["pairedDirectorySourceId"] = strPtr(plan.PairedDirectorySourceID)
	}
	if differs(plan.Schedule, base.Schedule) {
		body["schedule"] = strPtr(plan.Schedule)
	}
	if differs(plan.OrgUnitRootDN, base.OrgUnitRootDN) {
		body["orgUnitRootDn"] = strPtr(plan.OrgUnitRootDN)
	}
	if differs(plan.EnforcementMode, base.EnforcementMode) {
		body["enforcementMode"] = plan.EnforcementMode.ValueString()
	}
	for field, pair := range map[string][2]types.Bool{
		"autoApply":          {plan.AutoApply, base.AutoApply},
		"autoConfirmRenames": {plan.AutoConfirmRenames, base.AutoConfirmRenames},
		"enabled":            {plan.Enabled, base.Enabled},
		"mirrorOrgUnits":     {plan.MirrorOrgUnits, base.MirrorOrgUnits},
		"syncPassword":       {plan.SyncPassword, base.SyncPassword},
	} {
		if differs(pair[0], pair[1]) {
			body[field] = pair[0].ValueBool()
		}
	}
	group := func(name string) map[string]any {
		if name == "" {
			return body
		}
		if body[name] == nil {
			body[name] = map[string]any{}
		}
		return body[name].(map[string]any)
	}
	if differs(plan.RenameEnabled, base.RenameEnabled) {
		group("ladder")["renameEnabled"] = plan.RenameEnabled.ValueBool()
	}
	for _, n := range targetNumbers {
		want := *n.value(&plan)
		if !differs(want, *n.value(&base)) {
			continue
		}
		if n.nullable && want.ValueInt64() == never {
			group(n.group)[n.field] = nil
		} else {
			group(n.group)[n.field] = want.ValueInt64()
		}
	}
	if differs(plan.MaintenanceWindow, base.MaintenanceWindow) {
		// The API cannot remove a window: one that is removed is turned off.
		from, enabled := plan.MaintenanceWindow, true
		if from.IsNull() {
			from, enabled = base.MaintenanceWindow, false
		}
		var w maintenanceWindowModel
		diags.Append(from.As(ctx, &w, basetypes.ObjectAsOptions{})...)
		days := []int64{}
		diags.Append(w.Days.ElementsAs(ctx, &days, false)...)
		body["maintenanceWindow"] = map[string]any{
			"enabled":         enabled && w.Enabled.ValueBool(),
			"days":            days,
			"startMinute":     w.StartMinute.ValueInt64(),
			"durationMinutes": w.DurationMinutes.ValueInt64(),
		}
	}
	return body
}

func (r *targetSystemResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan targetSystemModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := map[string]any{
		"name":                    plan.Name.ValueString(),
		"type":                    plan.Type.ValueString(),
		"config":                  json.RawMessage(plan.Config.ValueString()),
		"bindPassword":            plan.BindPassword.ValueString(),
		"pairedDirectorySourceId": strPtr(plan.PairedDirectorySourceID),
		"schedule":                strPtr(plan.Schedule),
		"autoApply":               plan.AutoApply.ValueBool(),
		"autoConfirmRenames":      plan.AutoConfirmRenames.ValueBool(),
		"enabled":                 plan.Enabled.ValueBool(),
		"enforcementMode":         plan.EnforcementMode.ValueString(),
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := r.c.Do(ctx, http.MethodPost, "/targets", body, &created); err != nil {
		resp.Diagnostics.AddError("Target system not created", err.Error())
		return
	}
	// Read and recorded before the settings create does not take are
	// written: a failure there leaves a target that state knows.
	out, err := r.get(ctx, created.ID)
	if err != nil {
		resp.Diagnostics.AddError("Target system not read", err.Error()+fmt.Sprintf(". Target %q was created with the id %s. Import it.", plan.Name.ValueString(), created.ID))
		return
	}
	base := out.model(plan, &resp.Diagnostics)
	base.Config = plan.Config
	if resp.Diagnostics.HasError() {
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, base)...)
	r.write(ctx, created.ID, plan, base, &resp.State, &resp.Diagnostics)
}

func (r *targetSystemResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state targetSystemModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	r.write(ctx, state.ID.ValueString(), plan, state, &resp.State, &resp.Diagnostics)
}

// write sends what differs between base and plan, then records the target as read.
func (r *targetSystemResource) write(ctx context.Context, id string, plan, base targetSystemModel, state *tfsdk.State, diags *diag.Diagnostics) {
	body := plan.changes(ctx, base, diags)
	if diags.HasError() {
		return
	}
	if len(body) > 0 {
		if err := r.c.Do(ctx, http.MethodPatch, "/targets/"+url.PathEscape(id), body, nil); err != nil {
			diags.AddError("Target system not updated", err.Error())
			return
		}
	}
	out, err := r.get(ctx, id)
	if err != nil {
		diags.AddError("Target system not read", err.Error())
		return
	}
	next := out.model(plan, diags)
	// As written. A value the API stores differently shows at the next refresh.
	next.Config = plan.Config
	diags.Append(state.Set(ctx, next)...)
}

func (r *targetSystemResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state targetSystemModel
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
		resp.Diagnostics.AddError("Target system not read", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, out.model(state, &resp.Diagnostics))...)
}

// Delete asks first: the API answers a delete that is not confirmed with what
// Syntra still holds for the target.
func (r *targetSystemResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state targetSystemModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	target := "/targets/" + url.PathEscape(state.ID.ValueString())
	err := r.c.Do(ctx, http.MethodDelete, target, nil, nil)
	if client.IsKind(err, "target-not-empty") {
		var held struct {
			Counts struct {
				Accounts     int `json:"accounts"`
				Rules        int `json:"rules"`
				Entitlements int `json:"entitlements"`
			} `json:"counts"`
		}
		var p *client.Problem
		if errors.As(err, &p) {
			_ = json.Unmarshal(p.Body, &held)
		}
		c := held.Counts
		if c.Accounts+c.Rules+c.Entitlements > 0 && !state.ForceDestroy.ValueBool() {
			resp.Diagnostics.AddError("Target system not deleted", fmt.Sprintf(
				"Target %q has %d accounts, %d rules and %d entitlements in Syntra. Set force_destroy = true, apply, then destroy again.",
				state.Name.ValueString(), c.Accounts, c.Rules, c.Entitlements))
			return
		}
		err = r.c.Do(ctx, http.MethodDelete, target+"?confirm=true", nil, nil)
	}
	if err != nil && !client.IsNotFound(err) {
		resp.Diagnostics.AddError("Target system not deleted", err.Error())
	}
}

func (r *targetSystemResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	id := req.ID
	if !isUUID(id) {
		var list struct {
			Targets []apiTargetSystem `json:"targets"`
		}
		if err := r.c.Do(ctx, http.MethodGet, "/targets", nil, &list); err != nil {
			resp.Diagnostics.AddError("Target system not found", err.Error())
			return
		}
		found := ""
		for _, t := range list.Targets {
			if t.Name == id {
				found = t.ID
			}
		}
		if found == "" {
			resp.Diagnostics.AddError("Target system not found", "No target system is named \""+id+"\".")
			return
		}
		id = found
	}
	resp.Diagnostics.Append(resp.State.SetAttribute(ctx, path.Root("id"), id)...)
}
