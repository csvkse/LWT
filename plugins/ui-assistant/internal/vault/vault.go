package vault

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
	"regexp"
	"strings"
)

var (
	ErrNotFound   = errors.New("secret not found")
	validNameRe   = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	keyFileName   = "vault.key"
	keyLength     = 32
	sealedPrefix  = "v1:"
)

// Vault stores per-secret AES-256-GCM ciphertexts in a state directory.
type Vault struct {
	dir string
	key []byte
}

// Open loads or creates the 0600 master key in dir.
func Open(dir string) (*Vault, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}
	keyPath := filepath.Join(dir, keyFileName)
	data, err := os.ReadFile(keyPath)
	if err == nil {
		if len(data) != keyLength {
			return nil, fmt.Errorf("invalid vault key length: expected %d, got %d", keyLength, len(data))
		}
		return &Vault{dir: dir, key: data}, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read vault key: %w", err)
	}
	key := make([]byte, keyLength)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, fmt.Errorf("generate vault key: %w", err)
	}
	f, err := os.OpenFile(keyPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			existing, rerr := os.ReadFile(keyPath)
			if rerr == nil && len(existing) == keyLength {
				return &Vault{dir: dir, key: existing}, nil
			}
		}
		return nil, fmt.Errorf("create vault key: %w", err)
	}
	if _, err := f.Write(key); err != nil {
		f.Close()
		return nil, fmt.Errorf("write vault key: %w", err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("close vault key: %w", err)
	}
	_ = os.Chmod(keyPath, 0o600)
	return &Vault{dir: dir, key: key}, nil
}

func (v *Vault) path(name string) (string, error) {
	if !validNameRe.MatchString(name) {
		return "", fmt.Errorf("invalid secret name %q", name)
	}
	return filepath.Join(v.dir, name+".enc"), nil
}

// Encrypt seals plaintext with a fresh random nonce.
func (v *Vault) Encrypt(plaintext string) (string, error) {
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	ct := gcm.Seal(nonce, nonce, []byte(plaintext), nil)
	return sealedPrefix + base64.StdEncoding.EncodeToString(ct), nil
}

// Decrypt opens an encrypted secret value.
func (v *Vault) Decrypt(encoded string) (string, error) {
	if !strings.HasPrefix(encoded, sealedPrefix) {
		return "", errors.New("unsupported secret encoding")
	}
	data, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(encoded, sealedPrefix))
	if err != nil {
		return "", fmt.Errorf("decode secret: %w", err)
	}
	block, err := aes.NewCipher(v.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(data) < gcm.NonceSize() {
		return "", errors.New("ciphertext too short")
	}
	nonce, ct := data[:gcm.NonceSize()], data[gcm.NonceSize():]
	pt, err := gcm.Open(nil, nonce, ct, nil)
	if err != nil {
		return "", fmt.Errorf("decrypt secret: %w", err)
	}
	return string(pt), nil
}

// Set encrypts and atomically writes a 0600 secret file.
func (v *Vault) Set(name, plaintext string) error {
	p, err := v.path(name)
	if err != nil {
		return err
	}
	enc, err := v.Encrypt(plaintext)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(v.dir, ".secret-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(enc); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, p); err != nil {
		return err
	}
	_ = os.Chmod(p, 0o600)
	return nil
}

// Get decrypts a secret; ErrNotFound when absent.
func (v *Vault) Get(name string) (string, error) {
	p, err := v.path(name)
	if err != nil {
		return "", err
	}
	data, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return v.Decrypt(string(data))
}

// Has reports whether a secret is stored.
func (v *Vault) Has(name string) bool {
	p, err := v.path(name)
	if err != nil {
		return false
	}
	_, err = os.Stat(p)
	return err == nil
}

// Delete removes a stored secret.
func (v *Vault) Delete(name string) error {
	p, err := v.path(name)
	if err != nil {
		return err
	}
	err = os.Remove(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
