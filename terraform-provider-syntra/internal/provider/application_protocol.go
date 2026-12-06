package provider

import (
	"context"
	"net/http"
	"net/url"
	"reflect"
	"sort"

	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/setvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/objectplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/setdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/ssan9876/syntra/terraform-provider-syntra/internal/client"
)

// The SAML and OpenID Connect settings of an application. The API keeps each
// as one record per application, written whole with PUT and removed only with
// the application, so they are attributes of syntra_application and not
// resources of their own.

type samlModel struct {
	SPEntityID              types.String `tfsdk:"sp_entity_id"`
	ACSURLs                 types.Set    `tfsdk:"acs_urls"`
	DefaultACSURL           types.String `tfsdk:"default_acs_url"`
	NameIDFormat            types.String `tfsdk:"name_id_format"`
	NameIDClaim             types.String `tfsdk:"name_id_claim"`
	SPCertificates          types.Set    `tfsdk:"sp_certificates"`
	WantAuthnRequestsSigned types.Bool   `tfsdk:"want_authn_requests_signed"`
	EncryptAssertions       types.Bool   `tfsdk:"encrypt_assertions"`
	SignResponse            types.Bool   `tfsdk:"sign_response"`
	EncryptionCertificate   types.String `tfsdk:"encryption_certificate"`
	SLOURL                  types.String `tfsdk:"slo_url"`
	SLOBinding              types.String `tfsdk:"slo_binding"`
	AllowIDPInitiated       types.Bool   `tfsdk:"allow_idp_initiated"`
	WSFedEnabled            types.Bool   `tfsdk:"ws_fed_enabled"`
	AssertionLifetimeMS     types.Int64  `tfsdk:"assertion_lifetime_ms"`
}

var stringSet = types.SetType{ElemType: types.StringType}

var samlTypes = map[string]attr.Type{
	"sp_entity_id":               types.StringType,
	"acs_urls":                   stringSet,
	"default_acs_url":            types.StringType,
	"name_id_format":             types.StringType,
	"name_id_claim":              types.StringType,
	"sp_certificates":            stringSet,
	"want_authn_requests_signed": types.BoolType,
	"encrypt_assertions":         types.BoolType,
	"sign_response":              types.BoolType,
	"encryption_certificate":     types.StringType,
	"slo_url":                    types.StringType,
	"slo_binding":                types.StringType,
	"allow_idp_initiated":        types.BoolType,
	"ws_fed_enabled":             types.BoolType,
	"assertion_lifetime_ms":      types.Int64Type,
}

type apiSAML struct {
	SPEntityID              string   `json:"spEntityId"`
	ACSURLs                 []string `json:"acsUrls"`
	DefaultACSURL           *string  `json:"defaultAcsUrl"`
	NameIDFormat            string   `json:"nameIdFormat"`
	NameIDClaim             *string  `json:"nameIdClaim"`
	SPCertificates          []string `json:"spCertificates"`
	WantAuthnRequestsSigned bool     `json:"wantAuthnRequestsSigned"`
	EncryptAssertions       bool     `json:"encryptAssertions"`
	SignResponse            bool     `json:"signResponse"`
	EncryptionCertificate   *string  `json:"encryptionCertificate"`
	SLOURL                  *string  `json:"sloUrl"`
	SLOBinding              string   `json:"sloBinding"`
	AllowIDPInitiated       bool     `json:"allowIdpInitiated"`
	WSFedEnabled            bool     `json:"wsFedEnabled"`
	AssertionLifetimeMS     int64    `json:"assertionLifetimeMs"`
}

type oidcModel struct {
	ClientID                         types.String `tfsdk:"client_id"`
	RedirectURIs                     types.Set    `tfsdk:"redirect_uris"`
	PostLogoutRedirectURIs           types.Set    `tfsdk:"post_logout_redirect_uris"`
	BackchannelLogoutURI             types.String `tfsdk:"backchannel_logout_uri"`
	BackchannelLogoutSessionRequired types.Bool   `tfsdk:"backchannel_logout_session_required"`
	GrantTypes                       types.Set    `tfsdk:"grant_types"`
	ClientCredentialsEnabled         types.Bool   `tfsdk:"client_credentials_enabled"`
	Scopes                           types.Set    `tfsdk:"scopes"`
	TokenEndpointAuthMethod          types.String `tfsdk:"token_endpoint_auth_method"`
	AccessTokenTTLSeconds            types.Int64  `tfsdk:"access_token_ttl_seconds"`
	RefreshTokenTTLSeconds           types.Int64  `tfsdk:"refresh_token_ttl_seconds"`
	ClientSecret                     types.String `tfsdk:"client_secret"`
	ClientSecretVersion              types.Int64  `tfsdk:"client_secret_version"`
}

var oidcTypes = map[string]attr.Type{
	"client_id":                           types.StringType,
	"redirect_uris":                       stringSet,
	"post_logout_redirect_uris":           stringSet,
	"backchannel_logout_uri":              types.StringType,
	"backchannel_logout_session_required": types.BoolType,
	"grant_types":                         stringSet,
	"client_credentials_enabled":          types.BoolType,
	"scopes":                              stringSet,
	"token_endpoint_auth_method":          types.StringType,
	"access_token_ttl_seconds":            types.Int64Type,
	"refresh_token_ttl_seconds":           types.Int64Type,
	"client_secret":                       types.StringType,
	"client_secret_version":               types.Int64Type,
}

type apiOIDC struct {
	ClientID                         string   `json:"clientId"`
	RedirectURIs                     []string `json:"redirectUris"`
	PostLogoutRedirectURIs           []string `json:"postLogoutRedirectUris"`
	BackchannelLogoutURI             *string  `json:"backchannelLogoutUri"`
	BackchannelLogoutSessionRequired bool     `json:"backchannelLogoutSessionRequired"`
	GrantTypes                       []string `json:"grantTypes"`
	ClientCredentialsEnabled         bool     `json:"clientCredentialsEnabled"`
	Scopes                           []string `json:"scopes"`
	TokenEndpointAuthMethod          string   `json:"tokenEndpointAuthMethod"`
	AccessTokenTTLSeconds            int64    `json:"accessTokenTtlSeconds"`
	RefreshTokenTTLSeconds           int64    `json:"refreshTokenTtlSeconds"`
	// Set by a write that made or rotated the secret; never by a read.
	ClientSecret *string `json:"clientSecret"`
}

func stringsToSet(ctx context.Context, v []string, diags *diag.Diagnostics) types.Set {
	set, d := types.SetValueFrom(ctx, types.StringType, append([]string{}, v...))
	diags.Append(d...)
	return set
}

// setToStrings is the set in a fixed order, so two bodies compare.
func setToStrings(ctx context.Context, v types.Set, diags *diag.Diagnostics) []string {
	out := []string{}
	diags.Append(v.ElementsAs(ctx, &out, false)...)
	sort.Strings(out)
	return out
}

func staticStrings(v ...string) types.Set {
	vals := []attr.Value{}
	for _, s := range v {
		vals = append(vals, types.StringValue(s))
	}
	return types.SetValueMust(types.StringType, vals)
}

func (s apiSAML) object(ctx context.Context, diags *diag.Diagnostics) types.Object {
	obj, d := types.ObjectValueFrom(ctx, samlTypes, samlModel{
		SPEntityID:              types.StringValue(s.SPEntityID),
		ACSURLs:                 stringsToSet(ctx, s.ACSURLs, diags),
		DefaultACSURL:           optString(s.DefaultACSURL),
		NameIDFormat:            types.StringValue(s.NameIDFormat),
		NameIDClaim:             optString(s.NameIDClaim),
		SPCertificates:          stringsToSet(ctx, s.SPCertificates, diags),
		WantAuthnRequestsSigned: types.BoolValue(s.WantAuthnRequestsSigned),
		EncryptAssertions:       types.BoolValue(s.EncryptAssertions),
		SignResponse:            types.BoolValue(s.SignResponse),
		EncryptionCertificate:   optString(s.EncryptionCertificate),
		SLOURL:                  optString(s.SLOURL),
		SLOBinding:              types.StringValue(s.SLOBinding),
		AllowIDPInitiated:       types.BoolValue(s.AllowIDPInitiated),
		WSFedEnabled:            types.BoolValue(s.WSFedEnabled),
		AssertionLifetimeMS:     types.Int64Value(s.AssertionLifetimeMS),
	})
	diags.Append(d...)
	return obj
}

func (m samlModel) body(ctx context.Context, diags *diag.Diagnostics) map[string]any {
	return map[string]any{
		"spEntityId":              m.SPEntityID.ValueString(),
		"acsUrls":                 setToStrings(ctx, m.ACSURLs, diags),
		"defaultAcsUrl":           strPtr(m.DefaultACSURL),
		"nameIdFormat":            m.NameIDFormat.ValueString(),
		"nameIdClaim":             strPtr(m.NameIDClaim),
		"spCertificates":          setToStrings(ctx, m.SPCertificates, diags),
		"wantAuthnRequestsSigned": m.WantAuthnRequestsSigned.ValueBool(),
		"encryptAssertions":       m.EncryptAssertions.ValueBool(),
		"signResponse":            m.SignResponse.ValueBool(),
		"encryptionCertificate":   strPtr(m.EncryptionCertificate),
		"sloUrl":                  strPtr(m.SLOURL),
		"sloBinding":              m.SLOBinding.ValueString(),
		"allowIdpInitiated":       m.AllowIDPInitiated.ValueBool(),
		"wsFedEnabled":            m.WSFedEnabled.ValueBool(),
		"assertionLifetimeMs":     m.AssertionLifetimeMS.ValueInt64(),
	}
}

// object keeps the secret and its version from prev: no read returns them.
func (o apiOIDC) object(ctx context.Context, prev oidcModel, diags *diag.Diagnostics) types.Object {
	obj, d := types.ObjectValueFrom(ctx, oidcTypes, oidcModel{
		ClientID:                         types.StringValue(o.ClientID),
		RedirectURIs:                     stringsToSet(ctx, o.RedirectURIs, diags),
		PostLogoutRedirectURIs:           stringsToSet(ctx, o.PostLogoutRedirectURIs, diags),
		BackchannelLogoutURI:             optString(o.BackchannelLogoutURI),
		BackchannelLogoutSessionRequired: types.BoolValue(o.BackchannelLogoutSessionRequired),
		GrantTypes:                       stringsToSet(ctx, o.GrantTypes, diags),
		ClientCredentialsEnabled:         types.BoolValue(o.ClientCredentialsEnabled),
		Scopes:                           stringsToSet(ctx, o.Scopes, diags),
		TokenEndpointAuthMethod:          types.StringValue(o.TokenEndpointAuthMethod),
		AccessTokenTTLSeconds:            types.Int64Value(o.AccessTokenTTLSeconds),
		RefreshTokenTTLSeconds:           types.Int64Value(o.RefreshTokenTTLSeconds),
		ClientSecret:                     prev.ClientSecret,
		ClientSecretVersion:              prev.ClientSecretVersion,
	})
	diags.Append(d...)
	return obj
}

func (m oidcModel) body(ctx context.Context, diags *diag.Diagnostics) map[string]any {
	return map[string]any{
		"clientId":                         m.ClientID.ValueString(),
		"redirectUris":                     setToStrings(ctx, m.RedirectURIs, diags),
		"postLogoutRedirectUris":           setToStrings(ctx, m.PostLogoutRedirectURIs, diags),
		"backchannelLogoutUri":             strPtr(m.BackchannelLogoutURI),
		"backchannelLogoutSessionRequired": m.BackchannelLogoutSessionRequired.ValueBool(),
		"grantTypes":                       setToStrings(ctx, m.GrantTypes, diags),
		"clientCredentialsEnabled":         m.ClientCredentialsEnabled.ValueBool(),
		"scopes":                           setToStrings(ctx, m.Scopes, diags),
		"tokenEndpointAuthMethod":          m.TokenEndpointAuthMethod.ValueString(),
		"accessTokenTtlSeconds":            m.AccessTokenTTLSeconds.ValueInt64(),
		"refreshTokenTtlSeconds":           m.RefreshTokenTTLSeconds.ValueInt64(),
	}
}

// replaceWhenRemoved replaces the application when a set block is removed:
// the API removes the settings only with the application.
func replaceWhenRemoved() planmodifier.Object {
	return objectplanmodifier.RequiresReplaceIf(
		func(_ context.Context, req planmodifier.ObjectRequest, resp *objectplanmodifier.RequiresReplaceIfFuncResponse) {
			resp.RequiresReplace = !req.StateValue.IsNull() && req.PlanValue.IsNull()
		},
		"Removing the settings replaces the application.",
		"Removing the settings replaces the application.",
	)
}

func samlAttribute() schema.Attribute {
	flag := func(def bool, about string) schema.BoolAttribute {
		return schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(def), MarkdownDescription: about}
	}
	return schema.SingleNestedAttribute{
		Optional:            true,
		MarkdownDescription: "The SAML settings, for `type = \"saml\"`. Written whole. Left out, they are not managed. Removing them replaces the application.",
		PlanModifiers:       []planmodifier.Object{replaceWhenRemoved()},
		Attributes: map[string]schema.Attribute{
			"sp_entity_id": schema.StringAttribute{Required: true, MarkdownDescription: "Unique in the tenant."},
			"acs_urls": schema.SetAttribute{
				Required:    true,
				ElementType: types.StringType,
				Validators:  []validator.Set{setvalidator.SizeAtLeast(1)},
			},
			"default_acs_url": schema.StringAttribute{Optional: true, MarkdownDescription: "One of `acs_urls`."},
			"name_id_format": schema.StringAttribute{
				Optional: true,
				Computed: true,
				Default:  stringdefault.StaticString("urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"),
			},
			"name_id_claim": schema.StringAttribute{Optional: true},
			"sp_certificates": schema.SetAttribute{
				Optional:            true,
				Computed:            true,
				ElementType:         types.StringType,
				Default:             setdefault.StaticValue(staticStrings()),
				MarkdownDescription: "PEM certificates the service provider signs with.",
			},
			"want_authn_requests_signed": flag(true, "Default `true`. Needs a certificate in `sp_certificates`."),
			"encrypt_assertions":         flag(false, "Needs `encryption_certificate`."),
			"sign_response":              flag(false, ""),
			"encryption_certificate":     schema.StringAttribute{Optional: true, MarkdownDescription: "A PEM certificate."},
			"slo_url":                    schema.StringAttribute{Optional: true},
			"slo_binding": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("HTTP-POST"),
				MarkdownDescription: "`HTTP-POST` or `HTTP-Redirect`. Default `HTTP-POST`.",
				Validators:          []validator.String{stringvalidator.OneOf("HTTP-POST", "HTTP-Redirect")},
			},
			"allow_idp_initiated": flag(false, ""),
			"ws_fed_enabled":      flag(false, ""),
			"assertion_lifetime_ms": schema.Int64Attribute{
				Optional:            true,
				Computed:            true,
				Default:             int64default.StaticInt64(300000),
				MarkdownDescription: "`60000` to `3600000`. Default `300000`.",
				Validators:          []validator.Int64{int64validator.Between(60000, 3600000)},
			},
		},
	}
}

func oidcAttribute() schema.Attribute {
	uris := func() schema.SetAttribute {
		return schema.SetAttribute{Optional: true, Computed: true, ElementType: types.StringType, Default: setdefault.StaticValue(staticStrings())}
	}
	return schema.SingleNestedAttribute{
		Optional:            true,
		MarkdownDescription: "The OpenID Connect settings, for `type = \"oidc\"`. Written whole. Left out, they are not managed. Removing them replaces the application.",
		PlanModifiers:       []planmodifier.Object{replaceWhenRemoved()},
		Attributes: map[string]schema.Attribute{
			"client_id":                 schema.StringAttribute{Required: true},
			"redirect_uris":             uris(),
			"post_logout_redirect_uris": uris(),
			"backchannel_logout_uri":    schema.StringAttribute{Optional: true},
			"backchannel_logout_session_required": schema.BoolAttribute{
				Optional: true, Computed: true, Default: booldefault.StaticBool(false),
			},
			"grant_types": schema.SetAttribute{
				Optional:            true,
				Computed:            true,
				ElementType:         types.StringType,
				Default:             setdefault.StaticValue(staticStrings("authorization_code", "refresh_token")),
				MarkdownDescription: "`authorization_code` and `refresh_token`. Default both.",
				Validators:          []validator.Set{setvalidator.ValueStringsAre(stringvalidator.OneOf("authorization_code", "refresh_token"))},
			},
			"client_credentials_enabled": schema.BoolAttribute{
				Optional: true, Computed: true, Default: booldefault.StaticBool(false),
			},
			"scopes": schema.SetAttribute{
				Optional:            true,
				Computed:            true,
				ElementType:         types.StringType,
				Default:             setdefault.StaticValue(staticStrings("openid", "profile", "email")),
				MarkdownDescription: "Default `openid`, `profile` and `email`.",
			},
			"token_endpoint_auth_method": schema.StringAttribute{
				Optional:            true,
				Computed:            true,
				Default:             stringdefault.StaticString("client_secret_basic"),
				MarkdownDescription: "`client_secret_basic`, `client_secret_post` or `none`. Default `client_secret_basic`.",
				Validators:          []validator.String{stringvalidator.OneOf("client_secret_basic", "client_secret_post", "none")},
			},
			"access_token_ttl_seconds": schema.Int64Attribute{
				Optional:            true,
				Computed:            true,
				Default:             int64default.StaticInt64(3600),
				MarkdownDescription: "`60` to `86400`. Default `3600`.",
				Validators:          []validator.Int64{int64validator.Between(60, 86400)},
			},
			"refresh_token_ttl_seconds": schema.Int64Attribute{
				Optional:            true,
				Computed:            true,
				Default:             int64default.StaticInt64(1209600),
				MarkdownDescription: "`0` to `7776000`. `0` issues no refresh tokens. Default `1209600`.",
				Validators:          []validator.Int64{int64validator.Between(0, 7776000)},
			},
			"client_secret": schema.StringAttribute{
				Computed:            true,
				Sensitive:           true,
				MarkdownDescription: "The client secret, stored from the write that made it. Null when the client existed before Terraform managed it. Change `client_secret_version` to get a new one.",
			},
			"client_secret_version": schema.Int64Attribute{
				Optional:            true,
				MarkdownDescription: "Change this number to rotate the client secret.",
			},
		},
	}
}

func objectAs[T any](ctx context.Context, obj types.Object, diags *diag.Diagnostics) T {
	var out T
	diags.Append(obj.As(ctx, &out, basetypes.ObjectAsOptions{})...)
	return out
}

// readProtocol reads the settings state manages. Settings that are gone read
// as null.
func (r *applicationResource) readProtocol(ctx context.Context, id string, state applicationModel, diags *diag.Diagnostics) (types.Object, types.Object) {
	saml, oidc := types.ObjectNull(samlTypes), types.ObjectNull(oidcTypes)
	base := "/applications/" + url.PathEscape(id)
	if !state.SAML.IsNull() {
		var out apiSAML
		err := r.c.Do(ctx, http.MethodGet, base+"/saml", nil, &out)
		switch {
		case err == nil:
			saml = out.object(ctx, diags)
		case !client.IsNotFound(err):
			diags.AddError("SAML settings not read", err.Error())
		}
	}
	if !state.OIDC.IsNull() {
		var out apiOIDC
		err := r.c.Do(ctx, http.MethodGet, base+"/oidc", nil, &out)
		switch {
		case err == nil:
			oidc = out.object(ctx, objectAs[oidcModel](ctx, state.OIDC, diags), diags)
		case !client.IsNotFound(err):
			diags.AddError("OpenID Connect settings not read", err.Error())
		}
	}
	return saml, oidc
}

// writeSAML writes the planned settings when they differ from prior.
func (r *applicationResource) writeSAML(ctx context.Context, id string, plan, prior types.Object, diags *diag.Diagnostics) types.Object {
	if plan.IsNull() || plan.Equal(prior) {
		return plan
	}
	body := objectAs[samlModel](ctx, plan, diags).body(ctx, diags)
	if diags.HasError() {
		return prior
	}
	var out apiSAML
	if err := r.c.Do(ctx, http.MethodPut, "/applications/"+url.PathEscape(id)+"/saml", body, &out); err != nil {
		diags.AddError("SAML settings not written", err.Error())
		return prior
	}
	return out.object(ctx, diags)
}

// writeOIDC writes the planned settings when they differ from prior, and
// asks for a new secret when client_secret_version changed.
func (r *applicationResource) writeOIDC(ctx context.Context, id string, plan, prior types.Object, diags *diag.Diagnostics) types.Object {
	if plan.IsNull() {
		return plan
	}
	want := objectAs[oidcModel](ctx, plan, diags)
	body := want.body(ctx, diags)
	keep := oidcModel{ClientSecret: types.StringNull(), ClientSecretVersion: want.ClientSecretVersion}
	if !prior.IsNull() {
		have := objectAs[oidcModel](ctx, prior, diags)
		keep.ClientSecret = have.ClientSecret
		rotate := !want.ClientSecretVersion.Equal(have.ClientSecretVersion)
		if !rotate && reflect.DeepEqual(body, have.body(ctx, diags)) {
			return prior
		}
		body["rotateSecret"] = rotate
	}
	if diags.HasError() {
		return prior
	}
	var out apiOIDC
	if err := r.c.Do(ctx, http.MethodPut, "/applications/"+url.PathEscape(id)+"/oidc", body, &out); err != nil {
		diags.AddError("OpenID Connect settings not written", err.Error())
		return prior
	}
	if out.ClientSecret != nil {
		keep.ClientSecret = types.StringValue(*out.ClientSecret)
	}
	return out.object(ctx, keep, diags)
}
