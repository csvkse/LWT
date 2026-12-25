// Package audio validates synthesized audio before it is cached or served.
// Only uncompressed PCM WAV (RIFF/WAVE) is accepted: every supported backend
// is asked for WAV, and strict header checks keep malformed or oversized
// upstream responses out of the cache and browser.
package audio

import (
	"encoding/binary"
	"errors"
	"fmt"
	"time"
)

// ErrInvalidWAV marks malformed or unacceptable audio.
var ErrInvalidWAV = errors.New("invalid wav audio")

// WAVInfo describes validated PCM WAV audio.
type WAVInfo struct {
	SampleRate    int
	Channels      int
	BitsPerSample int
	DataBytes     int64
	Duration      time.Duration
	Size          int64
}

// ValidateWAV parses and validates data as PCM WAV. It rejects non-PCM
// encodings, truncated or oversized payloads, silent audio, and audio longer
// than maxDuration.
func ValidateWAV(data []byte, maxDuration time.Duration, maxBytes int64) (WAVInfo, error) {
	var info WAVInfo
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return info, fmt.Errorf("%w: 音频超过大小上限", ErrInvalidWAV)
	}
	if len(data) < 44 {
		return info, fmt.Errorf("%w: 数据过短", ErrInvalidWAV)
	}
	if string(data[0:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return info, fmt.Errorf("%w: 缺少 RIFF/WAVE 头", ErrInvalidWAV)
	}

	var (
		haveFmt  bool
		haveData bool
		dataOff  int
		dataLen  int
	)
	off := 12
	for off+8 <= len(data) {
		id := string(data[off : off+4])
		size := int(binary.LittleEndian.Uint32(data[off+4 : off+8]))
		body := off + 8
		if size < 0 || body+size > len(data) {
			return info, fmt.Errorf("%w: chunk %q 越界", ErrInvalidWAV, id)
		}
		switch id {
		case "fmt ":
			if size < 16 {
				return info, fmt.Errorf("%w: fmt chunk 过短", ErrInvalidWAV)
			}
			format := binary.LittleEndian.Uint16(data[body : body+2])
			channels := int(binary.LittleEndian.Uint16(data[body+2 : body+4]))
			sampleRate := int(binary.LittleEndian.Uint32(data[body+4 : body+8]))
			blockAlign := int(binary.LittleEndian.Uint16(data[body+12 : body+14]))
			bits := int(binary.LittleEndian.Uint16(data[body+14 : body+16]))
			if format != 1 {
				return info, fmt.Errorf("%w: 仅支持 PCM (format=1)", ErrInvalidWAV)
			}
			if channels < 1 || channels > 2 {
				return info, fmt.Errorf("%w: 声道数不支持", ErrInvalidWAV)
			}
			if sampleRate < 8000 || sampleRate > 96000 {
				return info, fmt.Errorf("%w: 采样率不支持", ErrInvalidWAV)
			}
			if bits != 8 && bits != 16 && bits != 24 && bits != 32 {
				return info, fmt.Errorf("%w: 位深不支持", ErrInvalidWAV)
			}
			if blockAlign != channels*bits/8 {
				return info, fmt.Errorf("%w: blockAlign 不匹配", ErrInvalidWAV)
			}
			info.SampleRate = sampleRate
			info.Channels = channels
			info.BitsPerSample = bits
			haveFmt = true
		case "data":
			dataOff = body
			dataLen = size
			haveData = true
		}
		// Chunks are word-aligned.
		next := body + size
		if size%2 == 1 {
			next++
		}
		if next <= off {
			return info, fmt.Errorf("%w: chunk 长度异常", ErrInvalidWAV)
		}
		off = next
		if haveFmt && haveData {
			break
		}
	}
	if !haveFmt {
		return info, fmt.Errorf("%w: 缺少 fmt chunk", ErrInvalidWAV)
	}
	if !haveData || dataLen <= 0 {
		return info, fmt.Errorf("%w: 缺少 data chunk", ErrInvalidWAV)
	}
	if dataOff+dataLen > len(data) {
		return info, fmt.Errorf("%w: 音频数据被截断", ErrInvalidWAV)
	}
	payload := data[dataOff : dataOff+dataLen]
	nonSilent := false
	for _, b := range payload {
		if b != 0 {
			nonSilent = true
			break
		}
	}
	if !nonSilent {
		return info, fmt.Errorf("%w: 音频为静音", ErrInvalidWAV)
	}
	bytesPerSec := int64(info.SampleRate) * int64(info.Channels) * int64(info.BitsPerSample/8)
	if bytesPerSec <= 0 {
		return info, fmt.Errorf("%w: 无效采样参数", ErrInvalidWAV)
	}
	dur := time.Duration(float64(dataLen) / float64(bytesPerSec) * float64(time.Second))
	if dur <= 0 {
		return info, fmt.Errorf("%w: 音频时长无效", ErrInvalidWAV)
	}
	if maxDuration > 0 && dur > maxDuration {
		return info, fmt.Errorf("%w: 音频时长超过上限", ErrInvalidWAV)
	}
	info.DataBytes = int64(dataLen)
	info.Duration = dur
	info.Size = int64(len(data))
	return info, nil
}
