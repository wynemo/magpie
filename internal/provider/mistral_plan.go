package provider

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"
)

// Mistral's billing API returns separate Vibe and API budgets. Since
// 2026-12-01 direct inference spends the API budget even with a Le Chat
// key. Only Mistral's harness (including Vibe over ACP) spends Vibe's.
// The direct provider shows both but routes by the API budget alone.
const (
	mistralBudgetURL       = "https://api.mistral.ai/v1/billing/budget"
	mistralSubscriptionURL = "https://api.mistral.ai/v1/billing/subscription"
	mistralWhoamiURL       = "https://console.mistral.ai/api/vibe/whoami"
)

// mistralPlanTitles are the plans billing names, as Vibe titles them.
var mistralPlanTitles = map[string]string{
	"FREE":       "Free",
	"INDIVIDUAL": "Pro",
	"EDU":        "Student",
	"TEAM":       "Team",
}

// mistralBudget: {"vibe_budget":{"usage_percentage":42.5,
// "initial_budget":300.0,"currency":"EUR","reset_at":"2026-11-01T00:00:00Z",
// "payg_enabled":false},"api_budget":{"usage_percentage":3.0,
// "initial_budget":50.0,"currency":"EUR","reset_at":"2026-11-01T00:00:00Z"}}
type mistralBudget struct {
	Vibe *mistralBudgetDetail `json:"vibe_budget"`
	API  *mistralBudgetDetail `json:"api_budget"`
}

type mistralBudgetDetail struct {
	UsagePercentage float64  `json:"usage_percentage"`
	InitialBudget   *float64 `json:"initial_budget"`
	Currency        string   `json:"currency"`
	ResetAt         string   `json:"reset_at"`
	PaygEnabled     *bool    `json:"payg_enabled"`
}

// mistralSubscription: {"plan_name":"INDIVIDUAL","payg_enabled":true,
// "vibe_payg_enabled":true,"enterprise":false}
type mistralSubscription struct {
	PlanName        string `json:"plan_name"`
	PaygEnabled     *bool  `json:"payg_enabled"`
	VibePaygEnabled *bool  `json:"vibe_payg_enabled"`
}

// The kinds of key whoami tells, lower-cased as Vibe reads them.
const (
	mistralChatKey = "chat"
	mistralAPIKey  = "api"
)

// mistralKeyKinds: what whoami said of a key, by its hash; a key's kind
// doesn't change, so it is asked once.
var mistralKeyKinds sync.Map

// MistralKeyKindForTest supplies whoami's answer without a network read.
func MistralKeyKindForTest(key, kind string) (restore func()) {
	h := sha256.Sum256([]byte(key))
	mistralKeyKinds.Store(h, kind)
	return func() { mistralKeyKinds.Delete(h) }
}

// mistralKeyKind is the key's plan_type, asked of whoami; a reply that
// can't be read is an error, never a kind.
func mistralKeyKind(ctx context.Context, key string) (string, error) {
	h := sha256.Sum256([]byte(key))
	if k, ok := mistralKeyKinds.Load(h); ok {
		return k.(string), nil
	}
	b, err := planBody(ctx, planQuotaSource{url: mistralWhoamiURL, bearer: true}, key)
	if err != nil {
		return "", err
	}
	var r struct {
		PlanType *string `json:"plan_type"`
	}
	if err := json.Unmarshal(b, &r); err != nil || r.PlanType == nil {
		return "", fmt.Errorf("mistral whoami: no plan_type in its reply")
	}
	k := strings.ToLower(strings.TrimSpace(*r.PlanType))
	mistralKeyKinds.Store(h, k)
	return k, nil
}

const mistralDirectNotice = "Since 2026-12-01, direct Mistral requests spend the API allowance. Use Vibe over ACP for the Vibe allowance."

// Old cards on disk called Vibe's budget "Month" and counted it for
// routing. Keep the reading visible after an upgrade, but never spend it
// on the direct route while waiting for a fresh API budget reading.
func mistralDirectWindows(ws []QuotaWindow) []QuotaWindow {
	out := slices.Clone(ws)
	vibe, notice := false, false
	for i := range out {
		if out[i].Name == "Month" || out[i].Name == "Vibe · Month" {
			out[i].Name, out[i].Aside = "Vibe · Month", true
			vibe = true
		}
		notice = notice || out[i].Display == mistralDirectNotice
	}
	if vibe && !notice {
		out = append(out, QuotaWindow{Name: "Mistral", Display: mistralDirectNotice, Text: true, Aside: true})
	}
	return out
}

// readMistralBudget shows a direct key's API budget. A Le Chat key also
// shows the Vibe budget for information; it can never keep the API route
// alive. An explicit zero budget is exhausted, not an unknown allowance.
func readMistralBudget(b []byte, kind string, payg *bool) ([]QuotaWindow, error) {
	var r mistralBudget
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, err
	}
	if kind != mistralAPIKey && kind != mistralChatKey {
		return []QuotaWindow{}, nil
	}
	out := []QuotaWindow{}
	if w, ok := mistralBudgetWindow(r.API, "API · Month", payg); ok {
		out = append(out, w)
	}
	if kind == mistralChatKey {
		if w, ok := mistralBudgetWindow(r.Vibe, "Vibe · Month", nil); ok {
			w.Aside = true
			out = append(out, w)
		}
		if len(out) > 0 {
			out = append(out, QuotaWindow{Name: "Mistral", Display: mistralDirectNotice, Text: true, Aside: true})
		}
	}
	return out, nil
}

func mistralBudgetWindow(v *mistralBudgetDetail, name string, payg *bool) (QuotaWindow, bool) {
	if v == nil || v.InitialBudget == nil || *v.InitialBudget < 0 {
		return QuotaWindow{}, false
	}
	used := max(0, v.UsagePercentage)
	w := QuotaWindow{Name: name, Used: min(100, used), Limit: *v.InitialBudget,
		Amount: *v.InitialBudget * used / 100, Unit: strings.ToUpper(strings.TrimSpace(v.Currency))}
	if *v.InitialBudget == 0 {
		w.Used = 100
	}
	if t, err := time.Parse(time.RFC3339, v.ResetAt); err == nil {
		w.ResetsAt = &t
		w.Span = t.Sub(t.AddDate(0, -1, 0))
	}
	if v.PaygEnabled != nil {
		payg = v.PaygEnabled
	}
	w.Aside = payg != nil && *payg
	return w, true
}

// readMistralPlan is the source's reader without a key to ask whoami
// with: it tells no window, since which budget a key spends is the key's.
func readMistralPlan(b []byte) (string, []QuotaWindow, error) {
	ws, err := readMistralBudget(b, "", nil)
	return "", ws, err
}

// mistralKeyWindows reads the direct API budget and, for a chat key, the
// informational Vibe budget. Its plan is asked only with a budget; the card
// stands without its name when billing/subscription can't be read. A key
// whose kind whoami doesn't tell has no card read: the organization's
// budget alone doesn't say which of its two it spends.
func mistralKeyWindows(ctx context.Context, src planQuotaSource, key string) (string, []QuotaWindow, error) {
	kind, err := mistralKeyKind(ctx, key)
	if err != nil {
		return "", nil, err
	}
	if kind != mistralChatKey && kind != mistralAPIKey {
		return "", []QuotaWindow{}, nil
	}
	b, err := planBody(ctx, src, key)
	if err != nil {
		return "", nil, err
	}
	ws, err := readMistralBudget(b, kind, nil)
	if err != nil || len(ws) == 0 {
		return "", ws, err
	}
	var sub mistralSubscription
	if sb, err := planBody(ctx, planQuotaSource{url: mistralSubscriptionURL, bearer: true}, key); err == nil && json.Unmarshal(sb, &sub) == nil {
		payg := sub.PaygEnabled
		ws, _ = readMistralBudget(b, kind, payg)
	}
	name := strings.ToUpper(strings.TrimSpace(sub.PlanName))
	plan := mistralPlanTitles[name]
	if plan == "" {
		plan = strings.TrimSpace(sub.PlanName)
	}
	return plan, ws, nil
}
