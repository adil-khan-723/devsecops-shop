package main

import (
	"log/slog"
	"testing"
	"time"
)

func envFrom(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestConfigDefaults(t *testing.T) {
	c, err := LoadConfig(envFrom(nil))
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 8080 || c.LogLevel != slog.LevelInfo || c.Latency != 0 || c.FailureRate != 0 ||
		c.DeclineAboveCents != 500_000 || c.ShutdownDrain != 3*time.Second {
		t.Errorf("unexpected defaults: %+v", c)
	}
}

func TestConfigOverrides(t *testing.T) {
	c, err := LoadConfig(envFrom(map[string]string{
		"PORT":                         "9090",
		"LOG_LEVEL":                    "debug",
		"PAYMENTS_LATENCY_MS":          "5000",
		"PAYMENTS_FAILURE_RATE":        "0.25",
		"PAYMENTS_DECLINE_ABOVE_CENTS": "1000",
		"SHUTDOWN_DRAIN_SECONDS":       "10",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Port != 9090 || c.LogLevel != slog.LevelDebug || c.Latency != 5*time.Second ||
		c.FailureRate != 0.25 || c.DeclineAboveCents != 1000 || c.ShutdownDrain != 10*time.Second {
		t.Errorf("overrides not applied: %+v", c)
	}
}

func TestConfigRejectsBadValues(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"port not a number":  {"PORT": "http"},
		"port zero":          {"PORT": "0"},
		"port too big":       {"PORT": "70000"},
		"unknown log level":  {"LOG_LEVEL": "verbose"},
		"latency negative":   {"PAYMENTS_LATENCY_MS": "-1"},
		"latency too big":    {"PAYMENTS_LATENCY_MS": "30001"},
		"latency in seconds": {"PAYMENTS_LATENCY_MS": "5s"},
		"failure rate > 1":   {"PAYMENTS_FAILURE_RATE": "2"},
		"failure rate < 0":   {"PAYMENTS_FAILURE_RATE": "-0.1"},
		"failure rate text":  {"PAYMENTS_FAILURE_RATE": "half"},
		"decline limit zero": {"PAYMENTS_DECLINE_ABOVE_CENTS": "0"},
		"drain too long":     {"SHUTDOWN_DRAIN_SECONDS": "61"},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := LoadConfig(envFrom(env)); err == nil {
				t.Errorf("LoadConfig(%v) succeeded, want an error", env)
			}
		})
	}
}
