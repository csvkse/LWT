package config

import (
	"errors"
	"fmt"
	"strings"
)

// Settings is the persisted gateway configuration. Defaults follow §6.7.4.
type Settings struct {
	DataPlaneEnabled             bool   `json:"dataPlaneEnabled"`
	Listen                       string `json:"listen"`
	MaxBodyBytes                 int64  `json:"maxBodyBytes"`
	MaxResponseBytes             int64  `json:"maxResponseBytes"`
	MaxConcurrency               int    `json:"maxConcurrency"`
	ConnectTimeoutMs             int    `json:"connectTimeoutMs"`
	TLSHandshakeTimeoutMs        int    `json:"tlsHandshakeTimeoutMs"`
	FirstByteTimeoutMs           int    `json:"firstByteTimeoutMs"`
	StreamIdleTimeoutMs          int    `json:"streamIdleTimeoutMs"`
	NonStreamTimeoutMs           int    `json:"nonStreamTimeoutMs"`
	MaxStreamDurationMs          int    `json:"maxStreamDurationMs"`
	DefaultCooldownMs            int    `json:"defaultCooldownMs"`
	CircuitFailureThreshold      int    `json:"circuitFailureThreshold"`
	CircuitWindowMs              int    `json:"circuitWindowMs"`
	AllowPrivateUpstreamsDefault bool   `json:"allowPrivateUpstreamsDefault"`
	AllowPassthroughModels       bool   `json:"allowPassthroughModels"`
	LogLevel                     string `json:"logLevel"`
}

func DefaultSettings() Settings {
	return Settings{
		DataPlaneEnabled:             false,
		Listen:                       "127.0.0.1:18096",
		MaxBodyBytes:                 16 * 1024 * 1024,
		MaxResponseBytes:             64 * 1024 * 1024,
		MaxConcurrency:               64,
		ConnectTimeoutMs:             10000,
		TLSHandshakeTimeoutMs:        10000,
		FirstByteTimeoutMs:           120000,
		StreamIdleTimeoutMs:          300000,
		NonStreamTimeoutMs:           300000,
		MaxStreamDurationMs:          0,
		DefaultCooldownMs:            30000,
		CircuitFailureThreshold:      3,
		CircuitWindowMs:              60000,
		AllowPrivateUpstreamsDefault: false,
		AllowPassthroughModels:       false,
		LogLevel:                     "info",
	}
}

func (s Settings) Validate() error {
	if s.MaxBodyBytes < 1024 || s.MaxBodyBytes > 256*1024*1024 {
		return errors.New("maxBodyBytes must be between 1KiB and 256MiB")
	}
	if s.MaxResponseBytes < 1024 || s.MaxResponseBytes > 512*1024*1024 {
		return errors.New("maxResponseBytes must be between 1KiB and 512MiB")
	}
	if s.MaxConcurrency < 1 || s.MaxConcurrency > 4096 {
		return errors.New("maxConcurrency must be between 1 and 4096")
	}
	if s.ConnectTimeoutMs < 100 || s.ConnectTimeoutMs > 120000 {
		return errors.New("connectTimeoutMs must be between 100 and 120000")
	}
	if s.TLSHandshakeTimeoutMs < 100 || s.TLSHandshakeTimeoutMs > 120000 {
		return errors.New("tlsHandshakeTimeoutMs must be between 100 and 120000")
	}
	if s.FirstByteTimeoutMs < 100 || s.FirstByteTimeoutMs > 900000 {
		return errors.New("firstByteTimeoutMs must be between 100 and 900000")
	}
	if s.StreamIdleTimeoutMs < 100 || s.StreamIdleTimeoutMs > 3600000 {
		return errors.New("streamIdleTimeoutMs must be between 100 and 3600000")
	}
	if s.NonStreamTimeoutMs < 100 || s.NonStreamTimeoutMs > 3600000 {
		return errors.New("nonStreamTimeoutMs must be between 100 and 3600000")
	}
	if s.MaxStreamDurationMs < 0 {
		return errors.New("maxStreamDurationMs must be >= 0")
	}
	if s.DefaultCooldownMs < 100 || s.DefaultCooldownMs > 3600000 {
		return errors.New("defaultCooldownMs must be between 100 and 3600000")
	}
	if s.CircuitFailureThreshold < 1 || s.CircuitFailureThreshold > 100 {
		return errors.New("circuitFailureThreshold must be between 1 and 100")
	}
	if s.CircuitWindowMs < 100 || s.CircuitWindowMs > 3600000 {
		return errors.New("circuitWindowMs must be between 100 and 3600000")
	}
	switch strings.ToLower(s.LogLevel) {
	case "debug", "info", "warn", "error":
	default:
		return fmt.Errorf("invalid logLevel %q", s.LogLevel)
	}
	return nil
}

func (s Settings) Normalize() Settings {
	s.LogLevel = strings.ToLower(strings.TrimSpace(s.LogLevel))
	if s.LogLevel == "" {
		s.LogLevel = "info"
	}
	return s
}
