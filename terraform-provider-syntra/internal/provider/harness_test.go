package provider

import (
	"context"
	"math/big"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-go/tftypes"
)

// harness drives the provider over the plugin protocol, as Terraform does:
// plan, apply, read and import, without the Terraform binary.
type harness struct {
	t       *testing.T
	srv     tfprotov6.ProviderServer
	schemas map[string]*tfprotov6.Schema
	data    map[string]*tfprotov6.Schema
	// warnings of the last apply or read.
	warnings string
}

type attrs = map[string]tftypes.Value

func str(v string) tftypes.Value   { return tftypes.NewValue(tftypes.String, v) }
func boolean(v bool) tftypes.Value { return tftypes.NewValue(tftypes.Bool, v) }
func number(v int) tftypes.Value   { return tftypes.NewValue(tftypes.Number, v) }
func strSet(v ...string) tftypes.Value {
	vals := []tftypes.Value{}
	for _, s := range v {
		vals = append(vals, str(s))
	}
	return tftypes.NewValue(tftypes.Set{ElementType: tftypes.String}, vals)
}

func numSet(v ...int) tftypes.Value {
	vals := []tftypes.Value{}
	for _, n := range v {
		vals = append(vals, number(n))
	}
	return tftypes.NewValue(tftypes.Set{ElementType: tftypes.Number}, vals)
}

// nested is a single nested attribute of a resource; attributes left out are null.
func (h *harness) nested(name, attribute string, values attrs) tftypes.Value {
	h.t.Helper()
	typ, _ := h.typeOf(name)
	return object(typ.AttributeTypes[attribute].(tftypes.Object), values)
}

// nestedSet is a set nested attribute of a resource.
func (h *harness) nestedSet(name, attribute string, items ...attrs) tftypes.Value {
	h.t.Helper()
	typ, _ := h.typeOf(name)
	set := typ.AttributeTypes[attribute].(tftypes.Set)
	vals := []tftypes.Value{}
	for _, item := range items {
		vals = append(vals, object(set.ElementType.(tftypes.Object), item))
	}
	return tftypes.NewValue(set, vals)
}

// inner reads a single nested attribute of a state.
func (h *harness) inner(state tftypes.Value, attribute string) map[string]any {
	h.t.Helper()
	var raw attrs
	if err := state.As(&raw); err != nil {
		h.t.Fatal(err)
	}
	return h.fields(raw[attribute])
}

func newHarness(t *testing.T, endpoint string, providerConfig attrs) *harness {
	t.Helper()
	ctx := context.Background()
	srv := providerserver.NewProtocol6(New("test")())()
	got, err := srv.GetProviderSchema(ctx, &tfprotov6.GetProviderSchemaRequest{})
	if err != nil {
		t.Fatal(err)
	}
	failOn(t, "schema", got.Diagnostics)
	h := &harness{t: t, srv: srv, schemas: got.ResourceSchemas, data: got.DataSourceSchemas}

	cfg := attrs{"endpoint": str(endpoint), "token": str("syntra_pat_test")}
	for k, v := range providerConfig {
		cfg[k] = v
	}
	typ := got.Provider.ValueType().(tftypes.Object)
	conf, err := srv.ConfigureProvider(ctx, &tfprotov6.ConfigureProviderRequest{Config: h.dynamic(typ, object(typ, cfg))})
	if err != nil {
		t.Fatal(err)
	}
	failOn(t, "configure", conf.Diagnostics)
	return h
}

func failOn(t *testing.T, what string, diags []*tfprotov6.Diagnostic) {
	t.Helper()
	if msg := errorsIn(diags); msg != "" {
		t.Fatalf("%s: %s", what, msg)
	}
}

func errorsIn(diags []*tfprotov6.Diagnostic) string {
	return diagsOf(diags, tfprotov6.DiagnosticSeverityError)
}

func diagsOf(diags []*tfprotov6.Diagnostic, severity tfprotov6.DiagnosticSeverity) string {
	var out []string
	for _, d := range diags {
		if d.Severity == severity {
			out = append(out, d.Summary+": "+d.Detail)
		}
	}
	return strings.Join(out, "; ")
}

// object fills the attributes left out with null.
func object(typ tftypes.Object, values attrs) tftypes.Value {
	full := attrs{}
	for name, t := range typ.AttributeTypes {
		if v, ok := values[name]; ok {
			full[name] = v
		} else {
			full[name] = tftypes.NewValue(t, nil)
		}
	}
	return tftypes.NewValue(typ, full)
}

func (h *harness) dynamic(typ tftypes.Type, v tftypes.Value) *tfprotov6.DynamicValue {
	h.t.Helper()
	dv, err := tfprotov6.NewDynamicValue(typ, v)
	if err != nil {
		h.t.Fatal(err)
	}
	return &dv
}

func (h *harness) value(typ tftypes.Type, dv *tfprotov6.DynamicValue) tftypes.Value {
	h.t.Helper()
	v, err := dv.Unmarshal(typ)
	if err != nil {
		h.t.Fatal(err)
	}
	return v
}

func (h *harness) typeOf(name string) (tftypes.Object, *tfprotov6.Schema) {
	h.t.Helper()
	sch, ok := h.schemas[name]
	if !ok {
		h.t.Fatalf("no resource %s", name)
	}
	return sch.ValueType().(tftypes.Object), sch
}

// fields reads a state object into Go values: string, bool, float64,
// []string, or nil for null.
func (h *harness) fields(state tftypes.Value) map[string]any {
	h.t.Helper()
	out := map[string]any{}
	if state.IsNull() {
		return out
	}
	var raw attrs
	if err := state.As(&raw); err != nil {
		h.t.Fatal(err)
	}
	for k, v := range raw {
		switch {
		case v.IsNull():
			out[k] = nil
		case v.Type().Is(tftypes.String):
			var s string
			_ = v.As(&s)
			out[k] = s
		case v.Type().Is(tftypes.Bool):
			var b bool
			_ = v.As(&b)
			out[k] = b
		case v.Type().Is(tftypes.Number):
			var n big.Float
			if err := v.As(&n); err != nil {
				h.t.Fatal(err)
			}
			out[k], _ = n.Float64()
		default:
			var items []tftypes.Value
			_ = v.As(&items)
			list := []string{}
			for _, item := range items {
				var s string
				_ = item.As(&s)
				list = append(list, s)
			}
			out[k] = list
		}
	}
	return out
}

type planned struct {
	state    tftypes.Value
	replaces []string
	private  []byte
}

// plan proposes config over prior the way Terraform core does: a computed
// attribute the configuration leaves out keeps its prior value, or is unknown
// on create. A nil config plans a destroy.
func (h *harness) plan(name string, prior tftypes.Value, config attrs) (planned, string) {
	h.t.Helper()
	typ, sch := h.typeOf(name)
	if prior.Type() == nil {
		prior = tftypes.NewValue(typ, nil)
	}
	conf, proposed := tftypes.NewValue(typ, nil), tftypes.NewValue(typ, nil)
	if config != nil {
		conf = object(typ, config)
		var priorAttrs attrs
		if !prior.IsNull() {
			_ = prior.As(&priorAttrs)
		}
		next := attrs{}
		for _, a := range sch.Block.Attributes {
			t := typ.AttributeTypes[a.Name]
			switch v, set := config[a.Name]; {
			case set:
				next[a.Name] = v
			case a.Computed && priorAttrs != nil:
				next[a.Name] = priorAttrs[a.Name]
			case a.Computed:
				next[a.Name] = tftypes.NewValue(t, tftypes.UnknownValue)
			default:
				next[a.Name] = tftypes.NewValue(t, nil)
			}
		}
		proposed = tftypes.NewValue(typ, next)
	}
	resp, err := h.srv.PlanResourceChange(context.Background(), &tfprotov6.PlanResourceChangeRequest{
		TypeName:         name,
		PriorState:       h.dynamic(typ, prior),
		ProposedNewState: h.dynamic(typ, proposed),
		Config:           h.dynamic(typ, conf),
	})
	if err != nil {
		h.t.Fatal(err)
	}
	if msg := errorsIn(resp.Diagnostics); msg != "" {
		return planned{}, msg
	}
	p := planned{state: h.value(typ, resp.PlannedState), private: resp.PlannedPrivate}
	for _, path := range resp.RequiresReplace {
		p.replaces = append(p.replaces, path.String())
	}
	return p, ""
}

// apply plans and applies. It returns the new state and any error text.
func (h *harness) apply(name string, prior tftypes.Value, config attrs) (tftypes.Value, string) {
	h.t.Helper()
	typ, _ := h.typeOf(name)
	if prior.Type() == nil {
		prior = tftypes.NewValue(typ, nil)
	}
	p, msg := h.plan(name, prior, config)
	if msg != "" {
		return prior, msg
	}
	conf := tftypes.NewValue(typ, nil)
	if config != nil {
		conf = object(typ, config)
	}
	resp, err := h.srv.ApplyResourceChange(context.Background(), &tfprotov6.ApplyResourceChangeRequest{
		TypeName:       name,
		PriorState:     h.dynamic(typ, prior),
		PlannedState:   h.dynamic(typ, p.state),
		Config:         h.dynamic(typ, conf),
		PlannedPrivate: p.private,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.warnings = diagsOf(resp.Diagnostics, tfprotov6.DiagnosticSeverityWarning)
	state := h.value(typ, resp.NewState)
	if !state.IsNull() && !state.IsFullyKnown() {
		h.t.Fatalf("%s: state has unknown values after apply: %s", name, state)
	}
	return state, errorsIn(resp.Diagnostics)
}

func (h *harness) mustApply(name string, prior tftypes.Value, config attrs) tftypes.Value {
	h.t.Helper()
	state, msg := h.apply(name, prior, config)
	if msg != "" {
		h.t.Fatalf("apply %s: %s", name, msg)
	}
	return state
}

func (h *harness) read(name string, state tftypes.Value) tftypes.Value {
	h.t.Helper()
	next, msg := h.tryRead(name, state)
	if msg != "" {
		h.t.Fatalf("read %s: %s", name, msg)
	}
	return next
}

// tryRead refreshes state. It returns the new state and any error text.
func (h *harness) tryRead(name string, state tftypes.Value) (tftypes.Value, string) {
	h.t.Helper()
	typ, _ := h.typeOf(name)
	resp, err := h.srv.ReadResource(context.Background(), &tfprotov6.ReadResourceRequest{TypeName: name, CurrentState: h.dynamic(typ, state)})
	if err != nil {
		h.t.Fatal(err)
	}
	h.warnings = diagsOf(resp.Diagnostics, tfprotov6.DiagnosticSeverityWarning)
	return h.value(typ, resp.NewState), errorsIn(resp.Diagnostics)
}

// importState imports by id, then reads, as `terraform import` does.
func (h *harness) importState(name, id string) (tftypes.Value, string) {
	h.t.Helper()
	typ, _ := h.typeOf(name)
	resp, err := h.srv.ImportResourceState(context.Background(), &tfprotov6.ImportResourceStateRequest{TypeName: name, ID: id})
	if err != nil {
		h.t.Fatal(err)
	}
	if msg := errorsIn(resp.Diagnostics); msg != "" {
		return tftypes.Value{}, msg
	}
	if len(resp.ImportedResources) != 1 {
		h.t.Fatalf("imported %d resources", len(resp.ImportedResources))
	}
	return h.read(name, h.value(typ, resp.ImportedResources[0].State)), ""
}

// noChanges fails unless planning the same configuration changes nothing.
func (h *harness) noChanges(name string, state tftypes.Value, config attrs) {
	h.t.Helper()
	p, msg := h.plan(name, state, config)
	if msg != "" {
		h.t.Fatalf("plan %s: %s", name, msg)
	}
	if !p.state.Equal(state) {
		diffs, _ := state.Diff(p.state)
		h.t.Fatalf("%s: a second plan is not empty: %v", name, diffs)
	}
}

func (h *harness) readData(name string, config attrs) (map[string]any, string) {
	h.t.Helper()
	sch, ok := h.data[name]
	if !ok {
		h.t.Fatalf("no data source %s", name)
	}
	typ := sch.ValueType().(tftypes.Object)
	resp, err := h.srv.ReadDataSource(context.Background(), &tfprotov6.ReadDataSourceRequest{TypeName: name, Config: h.dynamic(typ, object(typ, config))})
	if err != nil {
		h.t.Fatal(err)
	}
	if msg := errorsIn(resp.Diagnostics); msg != "" {
		return nil, msg
	}
	return h.fields(h.value(typ, resp.State)), ""
}
