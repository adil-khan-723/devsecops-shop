package main

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const testOrderID = "3f2b1c4e-8a9d-4e5f-b6a7-1c2d3e4f5a6b"

func defaultConfig(t *testing.T) Config {
	t.Helper()
	c, err := LoadConfig(func(string) string { return "" })
	if err != nil {
		t.Fatalf("default config: %v", err)
	}
	c.ShutdownDrain = 0
	return c
}

// newTestServer returns a ready server, its handler, and the buffer its logs go to.
func newTestServer(t *testing.T, cfg Config) (*Server, http.Handler, *bytes.Buffer) {
	t.Helper()
	var logs bytes.Buffer
	s := NewServer(cfg, newLogger(&logs, slog.LevelDebug))
	s.ready.Store(true)
	return s, s.Handler(), &logs
}

func chargeBody(orderID string, amount int64) string {
	b, _ := json.Marshal(chargeRequest{OrderID: orderID, AmountCents: amount, Currency: "USD", CustomerID: "oggy-customer-sub"})
	return string(b)
}

func do(h http.Handler, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeJSON[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(rec.Body.Bytes(), &v); err != nil {
		t.Fatalf("response is not JSON: %v\nbody: %s", err, rec.Body.String())
	}
	return v
}

// logLines parses the JSON log output, one object per line.
func logLines(t *testing.T, logs *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("log line is not JSON: %q", line)
		}
		out = append(out, m)
	}
	return out
}

func findLog(t *testing.T, logs *bytes.Buffer, msg string) map[string]any {
	t.Helper()
	for _, l := range logLines(t, logs) {
		if l["msg"] == msg {
			return l
		}
	}
	t.Fatalf("no log line with msg %q in:\n%s", msg, logs.String())
	return nil
}
