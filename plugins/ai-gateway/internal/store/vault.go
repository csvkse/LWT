package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const keyLength = 32

// SecretRecord is the on-disk AES-GCM ciphertext envelope for a channel key.
type SecretRecord struct {
	V          int    `json:"v"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// Vault holds the 32-byte AES-256 master key. It is immutable after creation.
type Vault struct {
	key []byte
}

// OpenOrCreateVault loads or exclusively creates <stateDir>/secrets.key with 0600.
func OpenOrCreateVault(stateDir string) (*Vault, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	_ = os.Chmod(stateDir, 0o700)
	keyPath := filepath.Join(stateDir, "secrets.key")
	data, err := os.ReadFile(keyPath)
	if err == nil {
		if len(data) != keyLength {
			return nil, fmt.Errorf("invalid secrets.key length: expected %d, got %d", keyLength, len(data))
		}
		_ = os.Chmod(keyPath, 0o600)
		return &Vault{key: data}, nil
	}
	if !os.IsNotExist(err) {
		return nil, fmt.Errorf("read secrets.key: %w", err)
	}
	key := make([]byte, keyLength)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, fmt.Errorf("generate vault key: %w", err)
	}
	f, err := os.OpenFile(keyPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create secrets.key: %w", err)
	}
	if _, err := f.Write(key); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("write secrets.key: %w", err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("close secrets.key: %w", err)
	}
	_ = os.Chmod(keyPath, 0o600)
	return &Vault{key: key}, nil
}

// ChannelAAD returns the AAD bound to a channel version.
func ChannelAAD(channelID string) []byte {
	return []byte("channel:" + channelID + ":v1")
}

// Encrypt encrypts plaintext for channelID using AES-256-GCM with AAD.
func (v *Vault) Encrypt(channelID, plaintext string) (SecretRecord, error) {
	if plaintext == "" {
		return SecretRecord{}, errors.New("empty plaintext")
	}
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return SecretRecord{}, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return SecretRecord{}, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return SecretRecord{}, err
	}
	ct := gcm.Seal(nil, nonce, []byte(plaintext), ChannelAAD(channelID))
	return SecretRecord{
		V:          1,
		Nonce:      base64.StdEncoding.EncodeToString(nonce),
		Ciphertext: base64.StdEncoding.EncodeToString(ct),
	}, nil
}

// Decrypt decrypts a SecretRecord bound to channelID.
func (v *Vault) Decrypt(channelID string, rec SecretRecord) (string, error) {
	if rec.V != 1 {
		return "", fmt.Errorf("unsupported secret version %d", rec.V)
	}
	nonce, err := base64.StdEncoding.DecodeString(rec.Nonce)
	if err != nil {
		return "", fmt.Errorf("decode nonce: %w", err)
	}
	ct, err := base64.StdEncoding.DecodeString(rec.Ciphertext)
	if err != nil {
		return "", fmt.Errorf("decode ciphertext: %w", err)
	}
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(nonce) != gcm.NonceSize() {
		return "", errors.New("invalid nonce length")
	}
	pt, err := gcm.Open(nil, nonce, ct, ChannelAAD(channelID))
	if err != nil {
		return "", errors.New("secret decryption failed")
	}
	return string(pt), nil
}
