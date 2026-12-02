package plugin

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Load the shipped plugin through the real Bun host, not just its Node
// exports. The harness is an offline subprocess speaking ACP and MCP.
func TestVibeACPProvider(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture executable uses a Unix shebang")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required for the ACP fixture")
	}
	sandbox(t)
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	dir, err := filepath.Abs("../../contrib/vibe-acp")
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(filepath.Join(dir, "fake-acp.js"))
	if err != nil {
		t.Fatal(err)
	}
	command := filepath.Join(t.TempDir(), "vibe-acp.mjs")
	if err := os.WriteFile(command, append([]byte("#!"+node+"\n"), source...), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VIBE_ACP_COMMAND", command)
	if err := os.MkdirAll(filepath.Dir(AuthPath()), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(AuthPath(), []byte(`{"vibe-acp":{"type":"api","key":"fixture-key"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Add(ctx, filepath.Join(dir, "index.js")); err != nil {
		t.Fatal(err)
	}
	ps, err := Providers(ctx)
	if err != nil || len(ps) != 1 || len(ps[0].Models) != 1 || ps[0].Models[0].ID != "devstral" {
		t.Fatalf("ACP models through host: %+v %v", ps, err)
	}
	res, err := Fetch(ctx, FetchRequest{Provider: "vibe-acp", Model: "devstral", NPM: "@ai-sdk/openai-compatible",
		URL: "https://vibe-acp.invalid/v1/chat/completions", Method: "POST",
		Body: []byte(`{"model":"devstral","stream":true,"messages":[{"role":"user","content":"Hello"}]}`)})
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != 200 || !strings.Contains(string(b), `"content":"Hello"`) || !strings.Contains(string(b), "[DONE]") {
		t.Fatalf("ACP reply through host: %d %s %v", res.StatusCode, b, err)
	}
}
