package provider

import (
	"context"
	"crypto/sha256"
	"testing"
	"time"
)

func TestMistralDirectRequestIsNotVibe(t *testing.T) {
	h := sha256.Sum256([]byte("direct-vibe-key"))
	mistralKeyKinds.Store(h, mistralChatKey)
	t.Cleanup(func() { mistralKeyKinds.Delete(h) })
	p := Provider{Preset: "mistral", Key: "direct-vibe-key", Chat: "https://api.mistral.ai/v1"}
	in := []byte(`{"model":"devstral","metadata":{"user":"owner"}}`)
	_, out := p.tested(context.Background(), "devstral", p.Chat+"/chat/completions", string(in))
	if string(out) != string(in) {
		t.Fatalf("direct request claimed to be Vibe: %s", out)
	}
}

func TestMistralOldCardCannotRouteByVibe(t *testing.T) {
	ws := []QuotaWindow{{Name: "Month", Used: 0, Limit: 150}}
	p := Provider{Preset: "mistral", Chat: "https://api.mistral.ai/v1"}
	if a := keyAllowanceOf(p, ws, time.Now()); len(a) != 0 {
		t.Fatalf("old Vibe reading treated as API allowance: %+v", a)
	}
	card := mistralDirectWindows(ws)
	if len(card) != 2 || !card[0].Aside || card[0].Name != "Vibe · Month" || card[1].Display != mistralDirectNotice {
		t.Fatalf("old card needs attribution and notice: %+v", card)
	}
	if ws[0].Aside || ws[0].Name != "Month" {
		t.Fatal("changed shared cached windows")
	}
	other := Provider{Preset: "openai", Chat: "https://api.openai.com/v1"}
	if a := keyAllowanceOf(other, ws, time.Now()); len(a) != 1 {
		t.Fatal("changed another provider's month")
	}
	relay := Provider{Preset: "mistral", Chat: "https://relay.example/v1"}
	if a := keyAllowanceOf(relay, ws, time.Now()); len(a) != 1 {
		t.Fatal("changed a relay's own monthly limit")
	}
}

func TestMistralDirectBudgetIsAPI(t *testing.T) {
	b := []byte(`{"vibe_budget":{"usage_percentage":0,"initial_budget":150,"currency":"USD"},"api_budget":{"usage_percentage":100,"initial_budget":15,"currency":"USD"}}`)
	ws, err := readMistralBudget(b, mistralChatKey, nil)
	if err != nil || len(ws) < 2 {
		t.Fatalf("want both budgets: %+v, %v", ws, err)
	}
	if ws[0].Name != "API · Month" || ws[0].Limit != 15 || ws[0].Used != 100 || ws[0].Aside {
		t.Fatalf("direct request must be stopped by API budget: %+v", ws[0])
	}
	if ws[1].Limit != 150 || !ws[1].Aside {
		t.Fatalf("Vibe budget is display only: %+v", ws[1])
	}
}
