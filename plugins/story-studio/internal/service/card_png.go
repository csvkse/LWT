package service

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"strings"

	"linuxwebtool.local/story-studio/internal/model"
)

var pngSignature = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

// ParseCardV2PNG extracts the base64-encoded "chara" tEXt chunk from a SillyTavern V2 PNG.
func ParseCardV2PNG(pngBytes []byte) (model.SillyTavernCardV2, error) {
	if len(pngBytes) < 8 || !bytes.Equal(pngBytes[:8], pngSignature) {
		return model.SillyTavernCardV2{}, errors.New("invalid png file header")
	}
	offset := 8
	for offset+12 <= len(pngBytes) {
		length := int(binary.BigEndian.Uint32(pngBytes[offset : offset+4]))
		chunkType := string(pngBytes[offset+4 : offset+8])
		dataStart := offset + 8
		dataEnd := dataStart + length
		if length < 0 || dataEnd+4 > len(pngBytes) {
			break
		}
		if chunkType == "tEXt" {
			chunkData := pngBytes[dataStart:dataEnd]
			if nul := bytes.IndexByte(chunkData, 0); nul > 0 {
				keyword := strings.ToLower(string(chunkData[:nul]))
				if keyword == "chara" || keyword == "ccv3" {
					b64 := strings.TrimSpace(string(chunkData[nul+1:]))
					decoded, err := base64.StdEncoding.DecodeString(b64)
					if err != nil {
						decoded, err = base64.RawStdEncoding.DecodeString(b64)
					}
					if err != nil {
						return model.SillyTavernCardV2{}, errors.New("invalid base64 in png chara chunk")
					}
					var v2 model.SillyTavernCardV2
					if err := json.Unmarshal(decoded, &v2); err != nil {
						return model.SillyTavernCardV2{}, err
					}
					// Support flat V1/V2 fallback where name is at top level.
					if strings.TrimSpace(v2.Data.Name) == "" {
						var flat model.SillyTavernCardV2Data
						if err := json.Unmarshal(decoded, &flat); err == nil && strings.TrimSpace(flat.Name) != "" {
							v2.Spec = "chara_card_v2"
							v2.SpecVersion = "2.0"
							v2.Data = flat
						}
					}
					return v2, nil
				}
			}
		}
		offset = dataEnd + 4
	}
	return model.SillyTavernCardV2{}, errors.New("no chara tEXt chunk found in png")
}
