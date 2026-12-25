package audio

import (
	"bytes"
	"encoding/binary"
	"testing"
	"time"
)

func makeWAV(sampleRate, channels, bits int, seconds float64, silent bool) []byte {
	bytesPerSample := bits / 8
	frames := int(float64(sampleRate) * seconds)
	dataLen := frames * channels * bytesPerSample
	var buf bytes.Buffer
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataLen))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(channels))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*channels*bytesPerSample))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(channels*bytesPerSample))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(bits))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataLen))
	payload := make([]byte, dataLen)
	if !silent {
		for i := range payload {
			payload[i] = byte(i % 251)
		}
	}
	buf.Write(payload)
	return buf.Bytes()
}

func TestValidateWAV(t *testing.T) {
	good := makeWAV(16000, 1, 16, 0.25, false)
	info, err := ValidateWAV(good, 10*time.Second, 1<<20)
	if err != nil {
		t.Fatalf("valid wav rejected: %v", err)
	}
	if info.SampleRate != 16000 || info.Channels != 1 || info.BitsPerSample != 16 {
		t.Fatalf("unexpected info: %+v", info)
	}
	if d := info.Duration; d < 200*time.Millisecond || d > 300*time.Millisecond {
		t.Fatalf("duration = %v", d)
	}

	cases := []struct {
		name string
		data []byte
		max  time.Duration
	}{
		{"empty", nil, time.Second},
		{"not riff", []byte("hello world hello world hello world hello world hello world"), time.Second},
		{"silent", makeWAV(16000, 1, 16, 0.1, true), time.Second},
		{"too long", makeWAV(16000, 1, 16, 2.0, false), time.Second},
		{"truncated", good[:len(good)-10], time.Second},
		{"too large", good, 0},
	}
	for _, tc := range cases {
		if tc.name == "too large" {
			if _, err := ValidateWAV(tc.data, tc.max, int64(len(good)-1)); err == nil {
				t.Fatalf("%s: expected error", tc.name)
			}
			continue
		}
		if _, err := ValidateWAV(tc.data, tc.max, 1<<20); err == nil {
			t.Fatalf("%s: expected error", tc.name)
		}
	}

	// Non-PCM encoding rejected.
	bad := makeWAV(16000, 1, 16, 0.1, false)
	bad[20] = 3 // format tag 3 (IEEE float)
	if _, err := ValidateWAV(bad, time.Second, 1<<20); err == nil {
		t.Fatalf("non-pcm accepted")
	}
}
