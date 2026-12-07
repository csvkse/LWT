package media

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	_ "image/png"
	"math"
	"strings"

	"lwt/panorama-360/internal/model"
)

// ProbeResult holds validated image format, dimensions, and inferred projection.
type ProbeResult struct {
	MimeType   string
	Extension  string
	Width      int
	Height     int
	Projection string
}

// ProbeAndThumbnail inspects raw image bytes using magic numbers, extracts dimensions,
// infers projection (XMP GPano -> aspect-ratio heuristic), and generates a 512x256 JPEG thumbnail
// for JPEG/PNG inputs when possible.
func ProbeAndThumbnail(data []byte, requestedProjection string) (ProbeResult, []byte, error) {
	if len(data) < 12 {
		return ProbeResult{}, nil, model.ErrInvalidMedia
	}

	mime, ext, w, h, img, ok := decodeMetadata(data)
	if !ok || w <= 0 || h <= 0 {
		return ProbeResult{}, nil, model.ErrInvalidMedia
	}

	proj := resolveProjection(data, w, h, requestedProjection)

	var thumb []byte
	if img != nil {
		thumb = encodeThumbnail(img, 512, 256)
	}

	return ProbeResult{
		MimeType:   mime,
		Extension:  ext,
		Width:      w,
		Height:     h,
		Projection: proj,
	}, thumb, nil
}

func decodeMetadata(data []byte) (mime, ext string, w, h int, img image.Image, ok bool) {
	// JPEG: FF D8 FF
	if len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		decoded, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			cfg, _, cfgErr := image.DecodeConfig(bytes.NewReader(data))
			if cfgErr != nil {
				return "", "", 0, 0, nil, false
			}
			return "image/jpeg", ".jpg", cfg.Width, cfg.Height, nil, true
		}
		b := decoded.Bounds()
		return "image/jpeg", ".jpg", b.Dx(), b.Dy(), decoded, true
	}

	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}) {
		decoded, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			cfg, _, cfgErr := image.DecodeConfig(bytes.NewReader(data))
			if cfgErr != nil {
				return "", "", 0, 0, nil, false
			}
			return "image/png", ".png", cfg.Width, cfg.Height, nil, true
		}
		b := decoded.Bounds()
		return "image/png", ".png", b.Dx(), b.Dy(), decoded, true
	}

	// WebP: RIFF....WEBP
	if len(data) >= 30 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		if ww, hh, parsed := parseWebPDimensions(data); parsed {
			return "image/webp", ".webp", ww, hh, nil, true
		}
	}

	return "", "", 0, 0, nil, false
}

func parseWebPDimensions(data []byte) (int, int, bool) {
	if len(data) < 30 {
		return 0, 0, false
	}
	chunk := string(data[12:16])
	switch chunk {
	case "VP8 ":
		if len(data) >= 30 && data[23] == 0x9D && data[24] == 0x01 && data[25] == 0x2A {
			w := int(binary.LittleEndian.Uint16(data[26:28]) & 0x3FFF)
			h := int(binary.LittleEndian.Uint16(data[28:30]) & 0x3FFF)
			return w, h, w > 0 && h > 0
		}
	case "VP8L":
		if len(data) >= 25 && data[20] == 0x2F {
			bits := binary.LittleEndian.Uint32(data[21:25])
			w := int(bits&0x3FFF) + 1
			h := int((bits>>14)&0x3FFF) + 1
			return w, h, w > 0 && h > 0
		}
	case "VP8X":
		if len(data) >= 30 {
			w := (int(data[24]) | int(data[25])<<8 | int(data[26])<<16) + 1
			h := (int(data[27]) | int(data[28])<<8 | int(data[29])<<16) + 1
			return w, h, w > 0 && h > 0
		}
	}
	return 0, 0, false
}

func resolveProjection(data []byte, w, h int, requested string) string {
	req := strings.TrimSpace(strings.ToLower(requested))
	if model.IsValidProjection(req) {
		return req
	}

	// Check XMP GPano:ProjectionType when present (many cameras strip XMP, so fallback below)
	scanLen := len(data)
	if scanLen > 65536 {
		scanLen = 65536
	}
	head := bytes.ToLower(data[:scanLen])
	if bytes.Contains(head, []byte("cylindrical")) {
		return model.ProjectionCylindrical
	}
	if bytes.Contains(head, []byte("equirectangular")) {
		return model.ProjectionEquirectangular
	}

	// Aspect-ratio heuristic (e.g. 2560x1280 = 2.0 -> equirectangular)
	ratio := float64(w) / float64(h)
	if math.Abs(ratio-2.0) <= 0.25 {
		return model.ProjectionEquirectangular
	}
	if ratio > 2.35 {
		return model.ProjectionCylindrical
	}
	return model.ProjectionEquirectangular
}

// encodeThumbnail downsamples src to maxW x maxH (preserving aspect ratio) using bilinear sampling.
func encodeThumbnail(src image.Image, maxW, maxH int) []byte {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if sw <= 0 || sh <= 0 {
		return nil
	}

	scale := math.Min(float64(maxW)/float64(sw), float64(maxH)/float64(sh))
	if scale > 1.0 {
		scale = 1.0
	}
	dw := int(math.Max(1, math.Round(float64(sw)*scale)))
	dh := int(math.Max(1, math.Round(float64(sh)*scale)))

	dst := image.NewRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		sy := float64(y) * float64(sh) / float64(dh)
		y0 := int(sy)
		y1 := y0 + 1
		if y1 >= sh {
			y1 = sh - 1
		}
		fy := sy - float64(y0)

		for x := 0; x < dw; x++ {
			sx := float64(x) * float64(sw) / float64(dw)
			x0 := int(sx)
			x1 := x0 + 1
			if x1 >= sw {
				x1 = sw - 1
			}
			fx := sx - float64(x0)

			c00 := color.NRGBAModel.Convert(src.At(sb.Min.X+x0, sb.Min.Y+y0)).(color.NRGBA)
			c10 := color.NRGBAModel.Convert(src.At(sb.Min.X+x1, sb.Min.Y+y0)).(color.NRGBA)
			c01 := color.NRGBAModel.Convert(src.At(sb.Min.X+x0, sb.Min.Y+y1)).(color.NRGBA)
			c11 := color.NRGBAModel.Convert(src.At(sb.Min.X+x1, sb.Min.Y+y1)).(color.NRGBA)

			r := bilerp(c00.R, c10.R, c01.R, c11.R, fx, fy)
			g := bilerp(c00.G, c10.G, c01.G, c11.G, fx, fy)
			b := bilerp(c00.B, c10.B, c01.B, c11.B, fx, fy)
			dst.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}

	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 82}); err != nil {
		return nil
	}
	return buf.Bytes()
}

func bilerp(c00, c10, c01, c11 uint8, fx, fy float64) uint8 {
	top := float64(c00)*(1-fx) + float64(c10)*fx
	bot := float64(c01)*(1-fx) + float64(c11)*fx
	v := top*(1-fy) + bot*fy
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v + 0.5)
}
