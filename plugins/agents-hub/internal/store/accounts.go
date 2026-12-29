package store

import (
	"fmt"
	"os"
)

// AccountsState is the private metadata for official subscription accounts.
// Credential bytes never live here; snapshots are stored under
// account-snapshots/ in the plugin state directory.
type AccountsState struct {
	Version       int               `json:"version"`
	ActiveByAgent map[string]string `json:"activeByAgent"`
	Accounts      []Account         `json:"accounts"`
}

// Account is one named official subscription snapshot. Applied holds the
// target path to content fingerprint recorded when the account was last
// adopted or switched to; it is private server state and never projected to
// API responses.
type Account struct {
	ID              string            `json:"id"`
	Agent           string            `json:"agent"`
	Label           string            `json:"label"`
	CreatedAt       string            `json:"createdAt"`
	UpdatedAt       string            `json:"updatedAt"`
	SnapshotVersion int               `json:"snapshotVersion"`
	CapturedFrom    string            `json:"capturedFrom,omitempty"`
	HasSnapshot     bool              `json:"hasSnapshot"`
	EmailHash       string            `json:"emailHash,omitempty"`
	Applied         map[string]string `json:"applied,omitempty"`
}

const (
	accountsFile         = "accounts.json"
	accountRecoveryFile  = "account-recovery.json"
	accountsStateVersion = 1
)

// LoadAccounts returns account metadata. A missing file is an empty state.
func (s *Store) LoadAccounts() (AccountsState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	state := AccountsState{Version: accountsStateVersion, ActiveByAgent: map[string]string{}, Accounts: []Account{}}
	err := s.readJSON(accountsFile, &state)
	if os.IsNotExist(err) {
		return state, nil
	}
	if err != nil {
		return AccountsState{}, fmt.Errorf("load accounts: %w", err)
	}
	if state.Version == 0 {
		state.Version = accountsStateVersion
	}
	if state.ActiveByAgent == nil {
		state.ActiveByAgent = map[string]string{}
	}
	if state.Accounts == nil {
		state.Accounts = []Account{}
	}
	return state, nil
}

// SaveAccounts persists account metadata atomically.
func (s *Store) SaveAccounts(state AccountsState) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if state.Version == 0 {
		state.Version = accountsStateVersion
	}
	if state.ActiveByAgent == nil {
		state.ActiveByAgent = map[string]string{}
	}
	if state.Accounts == nil {
		state.Accounts = []Account{}
	}
	return s.writeAtomic(accountsFile, state)
}

// AccountRecovery is the pre-switch baseline for one agent. Original may hold
// credential bytes and is never returned by the HTTP API.
type AccountRecovery struct {
	Pending           bool                           `json:"pending"`
	Agent             string                         `json:"agent"`
	AccountID         string                         `json:"accountId"`
	PreviousAccountID string                         `json:"previousAccountId,omitempty"`
	Files             map[string]AccountFileRecovery `json:"files"`
}

// AccountFileRecovery stores one target's original bytes, or that it was
// absent before the switch.
type AccountFileRecovery struct {
	Original []byte `json:"original,omitempty"`
	Missing  bool   `json:"missing,omitempty"`
}

// LoadAccountRecovery returns pending account switch baselines keyed by agent.
func (s *Store) LoadAccountRecovery() (map[string]AccountRecovery, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	records := map[string]AccountRecovery{}
	err := s.readJSON(accountRecoveryFile, &records)
	if os.IsNotExist(err) {
		return records, nil
	}
	if records == nil && err == nil {
		return nil, fmt.Errorf("invalid account recovery state")
	}
	if err != nil {
		return nil, err
	}
	if records == nil {
		records = map[string]AccountRecovery{}
	}
	return records, nil
}

// SaveAccountRecovery persists account switch baselines atomically.
func (s *Store) SaveAccountRecovery(records map[string]AccountRecovery) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if records == nil {
		records = map[string]AccountRecovery{}
	}
	return s.writeAtomic(accountRecoveryFile, records)
}
