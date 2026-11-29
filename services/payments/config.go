package main

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"
)

// Config is everything the service reads from its environment.
//
// Invalid values stop the service at startup ("fail fast"). A typo in a
// manifest then shows up as a crash loop with a clear message, instead of
// odd behaviour hours later.
type Config struct {
	Port              int           // PORT
	LogLevel          slog.Level    // LOG_LEVEL: debug | info | warn | error
	Latency           time.Duration // PAYMENTS_LATENCY_MS: extra delay per charge (demo)
	FailureRate       float64       // PAYMENTS_FAILURE_RATE: share of charges that fail with 503 (demo)
	DeclineAboveCents int64         // PAYMENTS_DECLINE_ABOVE_CENTS: larger charges are declined
	ShutdownDrain     time.Duration // SHUTDOWN_DRAIN_SECONDS: how long to report "not ready" before stopping
}

const (
	maxLatency = 30 * time.Second
	maxDrain   = 60 * time.Second
)

// LoadConfig reads the configuration. getenv is os.Getenv in production and a
// map lookup in tests.
func LoadConfig(getenv func(string) string) (Config, error) {
	c := Config{
		Port:              8080,
		LogLevel:          slog.LevelInfo,
		DeclineAboveCents: 500_000, // $5,000.00
		ShutdownDrain:     3 * time.Second,
	}

	if v := getenv("PORT"); v != "" {
		p, err := strconv.Atoi(v)
		if err != nil || p < 1 || p > 65535 {
			return c, fmt.Errorf("PORT must be 1-65535, got %q", v)
		}
		c.Port = p
	}

	if v := getenv("LOG_LEVEL"); v != "" {
		if err := c.LogLevel.UnmarshalText([]byte(strings.ToUpper(v))); err != nil {
			return c, fmt.Errorf("LOG_LEVEL must be debug, info, warn or error, got %q", v)
		}
	}

	if v := getenv("PAYMENTS_LATENCY_MS"); v != "" {
		ms, err := strconv.Atoi(v)
		if err != nil || ms < 0 || time.Duration(ms)*time.Millisecond > maxLatency {
			return c, fmt.Errorf("PAYMENTS_LATENCY_MS must be 0-%d, got %q", maxLatency.Milliseconds(), v)
		}
		c.Latency = time.Duration(ms) * time.Millisecond
	}

	if v := getenv("PAYMENTS_FAILURE_RATE"); v != "" {
		r, err := strconv.ParseFloat(v, 64)
		if err != nil || r < 0 || r > 1 {
			return c, fmt.Errorf("PAYMENTS_FAILURE_RATE must be between 0.0 and 1.0, got %q", v)
		}
		c.FailureRate = r
	}

	if v := getenv("PAYMENTS_DECLINE_ABOVE_CENTS"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 1 {
			return c, fmt.Errorf("PAYMENTS_DECLINE_ABOVE_CENTS must be a positive integer, got %q", v)
		}
		c.DeclineAboveCents = n
	}

	if v := getenv("SHUTDOWN_DRAIN_SECONDS"); v != "" {
		s, err := strconv.Atoi(v)
		if err != nil || s < 0 || time.Duration(s)*time.Second > maxDrain {
			return c, fmt.Errorf("SHUTDOWN_DRAIN_SECONDS must be 0-%d, got %q", int(maxDrain.Seconds()), v)
		}
		c.ShutdownDrain = time.Duration(s) * time.Second
	}

	return c, nil
}
