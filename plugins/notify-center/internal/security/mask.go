package security

import (
	"sort"
	"strings"
	"sync"
)

const (
	maxRegisteredSecrets = 512
	minSecretLen         = 4
)

// Masker 借鉴 GitHub Actions ::add-mask::，避免渠道 Token/Password 出现在日志或投递错误摘要中。
type Masker struct {
	mu       sync.RWMutex
	secrets  []string
	snapshot []string
}

func NewMasker() *Masker {
	return &Masker{}
}

func (m *Masker) Register(secret string) {
	if len(secret) < minSecretLen {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.secrets {
		if s == secret {
			return
		}
	}
	if len(m.secrets) >= maxRegisteredSecrets {
		m.secrets = m.secrets[1:]
	}
	m.secrets = append(m.secrets, secret)
	cp := make([]string, len(m.secrets))
	copy(cp, m.secrets)
	sort.Slice(cp, func(i, j int) bool { return len(cp[i]) > len(cp[j]) })
	m.snapshot = cp
}

func (m *Masker) Scrub(text string) string {
	if text == "" {
		return ""
	}
	m.mu.RLock()
	snap := m.snapshot
	m.mu.RUnlock()
	out := text
	for _, s := range snap {
		if strings.Contains(out, s) {
			out = strings.ReplaceAll(out, s, "***")
		}
	}
	return out
}
