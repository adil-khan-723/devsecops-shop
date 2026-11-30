// Command payments is the shop's mock payment service.
//
// It is internal only: orders calls POST /internal/charge, nothing else does
// (enforced by NetworkPolicy). It keeps no state, so any replica can answer
// any request. See api/internal.yaml for the contract.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck(os.Getenv))
	}
	if err := run(context.Background(), os.Getenv, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "payments:", err)
		os.Exit(1)
	}
}

// healthcheck lets the container check itself. Distroless images have no shell
// or curl, so the Dockerfile's HEALTHCHECK runs `/payments healthcheck`, which
// calls /readyz on the local port. Exit code 0 = ready, 1 = not ready.
// (Kubernetes ignores Docker HEALTHCHECK and uses its own probes; this is for
// docker-compose.)
func healthcheck(getenv func(string) string) int {
	cfg, err := LoadConfig(getenv)
	if err != nil {
		return 1
	}
	client := http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/readyz", cfg.Port))
	if err != nil {
		return 1
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

// run starts the server and blocks until ctx is cancelled or SIGTERM/SIGINT
// arrives, then shuts down gracefully.
func run(ctx context.Context, getenv func(string) string, stdout io.Writer) error {
	cfg, err := LoadConfig(getenv)
	if err != nil {
		return err
	}
	log := newLogger(stdout, cfg.LogLevel)
	tp, err := newTracerProvider(ctx, getenv)
	if err != nil {
		return fmt.Errorf("tracing: %w", err)
	}
	srv := NewServer(cfg, log)
	srv.tracer = tp.Tracer("payments")

	httpSrv := &http.Server{
		Addr:    fmt.Sprintf(":%d", cfg.Port),
		Handler: srv.Handler(),
		// Timeouts protect against slow or stuck clients (e.g. Slowloris, which
		// opens many connections and sends headers one byte at a time).
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      maxLatency + 10*time.Second, // must outlast the demo latency
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	// Kubernetes sends SIGTERM before stopping a pod; Ctrl+C sends SIGINT.
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGTERM, os.Interrupt)
	defer stop()

	listenErr := make(chan error, 1)
	go func() {
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			listenErr <- err
		}
	}()
	srv.ready.Store(true)
	log.Info("started",
		"port", cfg.Port,
		"latency_ms", cfg.Latency.Milliseconds(),
		"failure_rate", cfg.FailureRate,
		"decline_above_cents", cfg.DeclineAboveCents,
	)

	select {
	case err := <-listenErr:
		return fmt.Errorf("listen: %w", err)
	case <-ctx.Done():
	}

	// Graceful shutdown:
	//  1. Report "not ready" so Kubernetes / the load balancer stop sending new requests.
	//  2. Wait a moment for that change to reach them.
	//  3. Stop accepting connections and let in-flight requests finish.
	log.Info("shutdown signal received", "drain_seconds", cfg.ShutdownDrain.Seconds())
	srv.ready.Store(false)
	time.Sleep(cfg.ShutdownDrain)

	shutdownCtx, cancel := context.WithTimeout(context.Background(), maxLatency+5*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shutdown: %w", err)
	}
	// Send the spans still waiting in the batch, so the last requests' traces aren't lost.
	flushCtx, cancelFlush := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelFlush()
	if err := tp.Shutdown(flushCtx); err != nil {
		log.Warn("could not flush the last spans", "err", err.Error())
	}
	log.Info("stopped cleanly")
	return nil
}
