package share

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const passwordRounds = 10000

// GenerateToken returns a 128-bit URL-safe random token.
func GenerateToken() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// LoadOrCreateHMACKey loads the persistent HMAC signing key from volumeDir or creates a new 32-byte key.
func LoadOrCreateHMACKey(volumeDir string) ([]byte, error) {
	keyPath := filepath.Join(volumeDir, ".share_hmac.key")
	if raw, err := os.ReadFile(keyPath); err == nil && len(raw) >= 32 {
		return raw[:32], nil
	}
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, key, 0600); err != nil {
		return nil, err
	}
	return key, nil
}

// HashPassword produces a salted iterative SHA-256 hash string: "saltHex$rounds$hashHex".
func HashPassword(password string) string {
	var salt [16]byte
	_, _ = rand.Read(salt[:])
	digest := deriveHash(salt[:], password, passwordRounds)
	return fmt.Sprintf("%s$%d$%s", hex.EncodeToString(salt[:]), passwordRounds, hex.EncodeToString(digest))
}

// VerifyPassword verifies a plaintext password against a stored "saltHex$rounds$hashHex" string in constant time.
func VerifyPassword(storedHash, candidate string) bool {
	parts := strings.Split(storedHash, "$")
	if len(parts) != 3 {
		return false
	}
	salt, err := hex.DecodeString(parts[0])
	if err != nil {
		return false
	}
	rounds, err := strconv.Atoi(parts[1])
	if err != nil || rounds <= 0 || rounds > 200000 {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil {
		return false
	}
	actual := deriveHash(salt, candidate, rounds)
	return subtle.ConstantTimeCompare(expected, actual) == 1
}

func deriveHash(salt []byte, password string, rounds int) []byte {
	h := sha256.New()
	h.Write(salt)
	h.Write([]byte(password))
	sum := h.Sum(nil)
	for i := 1; i < rounds; i++ {
		h.Reset()
		h.Write(sum)
		h.Write(salt)
		sum = h.Sum(nil)
	}
	return sum
}

// SignUnlockToken creates an HMAC-SHA256 signed unlock token bound to shareID, passwordHash, and expiry.
func SignUnlockToken(hmacKey []byte, shareID, passwordHash string, ttl time.Duration) string {
	exp := time.Now().UTC().Add(ttl).Unix()
	payload := fmt.Sprintf("%s|%d", shareID, exp)
	mac := computeMAC(hmacKey, payload, passwordHash)
	return fmt.Sprintf("%s.%s", base64.RawURLEncoding.EncodeToString([]byte(payload)), mac)
}

// VerifyUnlockToken validates the HMAC signature and expiration of an unlock token.
func VerifyUnlockToken(hmacKey []byte, token, shareID, passwordHash string, now time.Time) bool {
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		return false
	}
	rawPayload, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return false
	}
	payload := string(rawPayload)
	fields := strings.Split(payload, "|")
	if len(fields) != 2 || fields[0] != shareID {
		return false
	}
	expUnix, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || now.UTC().Unix() > expUnix {
		return false
	}
	expectedMAC := computeMAC(hmacKey, payload, passwordHash)
	return hmac.Equal([]byte(expectedMAC), []byte(parts[1]))
}

func computeMAC(hmacKey []byte, payload, passwordHash string) string {
	mac := hmac.New(sha256.New, hmacKey)
	mac.Write([]byte(payload))
	mac.Write([]byte("|"))
	mac.Write([]byte(passwordHash))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
