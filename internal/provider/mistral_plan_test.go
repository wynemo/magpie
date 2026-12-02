package provider

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Both key kinds spend API allowance on the direct provider. The fixtures
// are Mistral Vibe billing replies, including the Student plan's 15/150 split.
func TestMistralKeyBudgets(t *testing.T) {
	type reply struct {
		status int
		body   string
	}
	var budget, sub reply
	who := reply{200, `{"plan_type":"CHAT","plan_name":"EDU","prompt_switching_to_pro_plan":false}`}
	var auths []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auths = append(auths, r.Host+" "+r.Header.Get("Authorization"))
		var rep reply
		switch r.URL.Path {
		case "/api/vibe/whoami":
			rep = who
		case "/v1/billing/budget":
			rep = budget
		case "/v1/billing/subscription":
			rep = sub
		default:
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(rep.status)
		w.Write([]byte(rep.body))
	}))
	t.Cleanup(srv.Close)
	addr := srv.Listener.Addr().String()
	old := http.DefaultClient.Transport
	http.DefaultClient.Transport = &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, network, addr)
		},
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	t.Cleanup(func() { http.DefaultClient.Transport = old })

	mistralKeyKinds.Clear()
	t.Cleanup(mistralKeyKinds.Clear)
	const budgets = `{"vibe_budget":{"usage_percentage":0.43,"initial_budget":150,"currency":"USD","reset_at":"2026-12-01T00:00:00Z","payg_enabled":false},"api_budget":{"usage_percentage":100,"initial_budget":15,"currency":"USD","reset_at":"2026-12-01T00:00:00Z","payg_enabled":false}}`
	budget = reply{200, budgets}
	sub = reply{200, `{"plan_name":"EDU","payg_enabled":true,"vibe_payg_enabled":true}`}
	p := Provider{ID: "mistral", Chat: "https://api.mistral.ai/v1", Key: "vibe-key"}
	src, ok := planQuotaSourceOf(p)
	if !ok || src.url != mistralBudgetURL || src.sure {
		t.Fatalf("source: %+v %v", src, ok)
	}
	read := func() (string, []QuotaWindow, error) {
		auths = nil
		plan, ws, _, err := planKeyWindows(context.Background(), p, src, p.Key)
		return plan, ws, err
	}
	plan, ws, err := read()
	if err != nil || plan != "Student" || len(ws) != 3 {
		t.Fatalf("student: %q %+v %v", plan, ws, err)
	}
	w := ws[0]
	reset := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	if w.Name != "API · Month" || w.Used != 100 || w.Limit != 15 || w.Amount != 15 || w.Unit != "USD" || w.ResetsAt == nil || !w.ResetsAt.Equal(reset) || w.Span != 30*24*time.Hour || w.Aside {
		t.Errorf("API window: %+v", w)
	}
	if ws[1].Name != "Vibe · Month" || ws[1].Limit != 150 || !ws[1].Aside {
		t.Errorf("informational Vibe: %+v", ws[1])
	}
	if !ws[2].Text || !ws[2].Aside || ws[2].Display != mistralDirectNotice {
		t.Errorf("billing notice: %+v", ws[2])
	}
	a := allowanceOf(ws, time.Now())
	if len(a) != 1 || a[0].Used != 100 {
		t.Errorf("routing must use API only: %+v", a)
	}
	want := []string{"console.mistral.ai Bearer vibe-key", "api.mistral.ai Bearer vibe-key", "api.mistral.ai Bearer vibe-key"}
	if strings.Join(auths, "|") != strings.Join(want, "|") {
		t.Errorf("asked %q", auths)
	}
	if _, _, err := read(); err != nil || len(auths) != 2 {
		t.Errorf("whoami not cached: %q %v", auths, err)
	}

	// The organization's API payg is used, never its Vibe payg. A budget's
	// own false overrules the subscription's true (checked above).
	budget = reply{200, `{"vibe_budget":{"usage_percentage":0,"initial_budget":150},"api_budget":{"usage_percentage":120,"initial_budget":15}}`}
	sub = reply{200, `{"plan_name":"INDIVIDUAL","payg_enabled":true,"vibe_payg_enabled":false}`}
	if plan, ws, err := read(); err != nil || plan != "Pro" || !ws[0].Aside || ws[0].Amount != 18 {
		t.Errorf("API payg: %q %+v %v", plan, ws, err)
	}
	sub = reply{200, `{"plan_name":"INDIVIDUAL","payg_enabled":false,"vibe_payg_enabled":true}`}
	if _, ws, err := read(); err != nil || ws[0].Aside {
		t.Errorf("Vibe payg must not enable API payg: %+v %v", ws, err)
	}
	sub = reply{500, `{"message":"boom"}`}
	if plan, ws, err := read(); err != nil || plan != "" || len(ws) != 3 || ws[0].Aside {
		t.Errorf("no subscription: %q %+v %v", plan, ws, err)
	}

	// Studio keys show API only; kinds whoami cannot identify are unknown.
	who = reply{200, `{"plan_type":"API"}`}
	p.Key = "studio-key"
	if _, ws, err := read(); err != nil || len(ws) != 1 || ws[0].Name != "API · Month" {
		t.Errorf("studio: %+v %v", ws, err)
	}
	for _, c := range []struct {
		key, body string
		fails     bool
	}{
		{"code-key", `{"plan_type":"MISTRAL_CODE"}`, false},
		{"odd-key", `{"plan_name":"EDU"}`, true},
	} {
		who = reply{200, c.body}
		p.Key = c.key
		if _, ws, err := read(); (err != nil) != c.fails || len(ws) != 0 || len(auths) != 1 {
			t.Errorf("unknown kind: %+v %v %q", ws, err, auths)
		}
	}
	who = reply{502, `{"message":"Bad Gateway"}`}
	p.Key = "down-key"
	if _, _, err := read(); err == nil {
		t.Error("failed whoami must be an error")
	}
	if _, ok := mistralKeyKinds.Load(sha256.Sum256([]byte(p.Key))); ok {
		t.Error("failed whoami cached")
	}
	who = reply{200, `{"plan_type":"CHAT"}`}
	p.Key = "vibe-key"
	budget = reply{401, `{"message":"Invalid API Key"}`}
	if _, _, err := read(); err == nil || !strings.Contains(err.Error(), "Invalid API Key") {
		t.Errorf("refused: %v", err)
	}
}

func TestMistralZeroAndMissingBudgets(t *testing.T) {
	for _, c := range []struct {
		name, body string
		count      int
		spent      bool
	}{
		{"free", `{"api_budget":{"initial_budget":0,"usage_percentage":0},"vibe_budget":{"initial_budget":10,"usage_percentage":0}}`, 3, true},
		{"API only", `{"api_budget":{"initial_budget":15,"usage_percentage":20}}`, 2, false},
		{"Vibe only", `{"vibe_budget":{"initial_budget":150,"usage_percentage":20}}`, 2, false},
		{"missing", `{}`, 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ws, err := readMistralBudget([]byte(c.body), mistralChatKey, nil)
			if err != nil || len(ws) != c.count {
				t.Fatalf("%+v %v", ws, err)
			}
			a := allowanceOf(ws, time.Now())
			if c.name == "Vibe only" && len(a) != 0 {
				t.Errorf("missing API must remain unknown: %+v", a)
			}
			if c.spent && (len(a) != 1 || a[0].Used != 100) {
				t.Errorf("zero API budget must stop routing: %+v", a)
			}
		})
	}
	for _, c := range []struct{ body, unit string }{
		{`"currency":"EUR"`, "EUR"}, {`"currency":" eur "`, "EUR"}, {`"currency":""`, ""}, {`"x":1`, ""},
	} {
		ws, err := readMistralBudget([]byte(`{"api_budget":{"initial_budget":15,"usage_percentage":20,`+c.body+`}}`), mistralAPIKey, nil)
		if err != nil || len(ws) != 1 || ws[0].Unit != c.unit {
			t.Errorf("currency: %+v %v", ws, err)
		}
	}
	if _, err := readMistralBudget([]byte(`{`), mistralChatKey, nil); err == nil {
		t.Error("invalid JSON accepted")
	}
}
