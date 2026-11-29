package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

// TestGracefulShutdown starts the real server, begins a slow charge, then
// asks the server to stop. The in-flight charge must still complete.
func TestGracefulShutdown(t *testing.T) {
	port := freePort(t)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	env := envFrom(map[string]string{
		"PORT":                   fmt.Sprint(port),
		"PAYMENTS_LATENCY_MS":    "300",
		"SHUTDOWN_DRAIN_SECONDS": "0",
	})

	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- run(ctx, env, io.Discard) }()

	waitUntilUp(t, base+"/healthz")

	inflight := make(chan int, 1)
	go func() {
		resp, err := http.Post(base+"/internal/charge", "application/json", strings.NewReader(chargeBody(testOrderID, 100)))
		if err != nil {
			inflight <- -1
			return
		}
		resp.Body.Close()
		inflight <- resp.StatusCode
	}()

	time.Sleep(100 * time.Millisecond) // the charge is now waiting on its 300 ms delay
	stop()                             // like SIGTERM

	if code := <-inflight; code != http.StatusOK {
		t.Errorf("in-flight charge got %d, want 200 (it should finish during shutdown)", code)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("run returned %v, want nil", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server did not stop within 5s")
	}
	if _, err := http.Get(base + "/healthz"); err == nil {
		t.Error("server still accepting connections after shutdown")
	}
}

func TestHealthcheckSubcommand(t *testing.T) {
	port := freePort(t)
	env := envFrom(map[string]string{"PORT": fmt.Sprint(port), "SHUTDOWN_DRAIN_SECONDS": "0"})

	if code := healthcheck(env); code != 1 {
		t.Errorf("no server running: healthcheck = %d, want 1", code)
	}

	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- run(ctx, env, io.Discard) }()
	waitUntilUp(t, fmt.Sprintf("http://127.0.0.1:%d/healthz", port))

	if code := healthcheck(env); code != 0 {
		t.Errorf("server ready: healthcheck = %d, want 0", code)
	}
	stop()
	<-done
}

func TestRunFailsFastOnBadConfig(t *testing.T) {
	err := run(context.Background(), envFrom(map[string]string{"PAYMENTS_FAILURE_RATE": "2"}), io.Discard)
	if err == nil || !strings.Contains(err.Error(), "PAYMENTS_FAILURE_RATE") {
		t.Errorf("run() = %v, want a PAYMENTS_FAILURE_RATE error", err)
	}
}

func waitUntilUp(t *testing.T, url string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if resp, err := http.Get(url); err == nil {
			resp.Body.Close()
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("server at %s never came up", url)
}
