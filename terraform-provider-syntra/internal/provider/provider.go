// Package provider is the Terraform provider for Syntra.
package provider

import (
	"context"
	"os"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

type syntraProvider struct{ version string }

// pollInterval overrides the wait between reads of a held change. Tests set it.
var pollInterval time.Duration

type providerModel struct {
	Endpoint        types.String `tfsdk:"endpoint"`
	Token           types.String `tfsdk:"token"`
	ChangeReason    types.String `tfsdk:"change_reason"`
	ApprovalTimeout types.String `tfsdk:"approval_timeout"`
}

// New returns the provider factory.
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &syntraProvider{version: version} }
}

func (p *syntraProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "syntra"
	resp.Version = p.version
}

func (p *syntraProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		MarkdownDescription: "Manages one Syntra tenant through its administration API. Needs Syntra 1.26.0 or later.",
		Attributes: map[string]schema.Attribute{
			"endpoint": schema.StringAttribute{
				Optional:            true,
				MarkdownDescription: "The tenant's address, such as `https://acme.syntra.example`. Also read from `SYNTRA_ENDPOINT`.",
			},
			"token": schema.StringAttribute{
				Optional:            true,
				Sensitive:           true,
				MarkdownDescription: "An API token (`syntra_pat_…`). Its scopes must name the permission each resource lists. Also read from `SYNTRA_TOKEN`.",
			},
			"change_reason": schema.StringAttribute{
				Optional:            true,
				MarkdownDescription: "The reason sent when Change control holds a write for a second administrator.",
			},
			"approval_timeout": schema.StringAttribute{
				Optional:            true,
				MarkdownDescription: "How long an apply waits for a held change to be approved, as a Go duration. Default `10m`.",
			},
		},
	}
}

func (p *syntraProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if cfg.Endpoint.IsUnknown() || cfg.Token.IsUnknown() {
		resp.Diagnostics.AddError("Provider settings not known", "endpoint and token must be known before the provider is used.")
		return
	}
	endpoint := cfg.Endpoint.ValueString()
	if endpoint == "" {
		endpoint = os.Getenv("SYNTRA_ENDPOINT")
	}
	token := cfg.Token.ValueString()
	if token == "" {
		token = os.Getenv("SYNTRA_TOKEN")
	}
	if endpoint == "" {
		resp.Diagnostics.AddAttributeError(path.Root("endpoint"), "Endpoint not set", "Set endpoint or SYNTRA_ENDPOINT.")
	}
	if token == "" {
		resp.Diagnostics.AddAttributeError(path.Root("token"), "Token not set", "Set token or SYNTRA_TOKEN.")
	}
	if resp.Diagnostics.HasError() {
		return
	}
	c, err := client.New(endpoint, token, p.version)
	if err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("endpoint"), "Endpoint not valid", err.Error())
		return
	}
	c.ChangeReason = cfg.ChangeReason.ValueString()
	if pollInterval > 0 {
		c.PollInterval = pollInterval
	}
	if v := cfg.ApprovalTimeout.ValueString(); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d <= 0 {
			resp.Diagnostics.AddAttributeError(path.Root("approval_timeout"), "Approval timeout not valid", "Use a duration such as 10m.")
			return
		}
		c.ApprovalTimeout = d
	}
	resp.ResourceData = c
	resp.DataSourceData = c
}

func (p *syntraProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		newGroupResource,
		newGroupMembershipRuleResource,
		newOrgUnitResource,
		newApplicationResource,
		newApplicationAssignmentResource,
		newApplicationClaimMappingResource,
		newWebhookEndpointResource,
		newProductResource,
		newTargetSystemResource,
	}
}

func (p *syntraProvider) DataSources(context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		newGroupDataSource,
		newPersonDataSource,
	}
}
