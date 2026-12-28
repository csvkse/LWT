package service

import (
	"strconv"
	"strings"
	"unicode/utf16"
)

// AssistantStreamCallbacks receives incremental assistant output and tool progress events.
type AssistantStreamCallbacks struct {
	OnDelta  func(text string) error
	OnStatus func(text string) error
}

type streamMode int

const (
	modeUndecided streamMode = iota
	modeJSON
	modePlain
)

type jsonExpect int

const (
	expectObjOpen jsonExpect = iota
	expectKeyOrEnd
	expectColon
	expectValue
	expectCommaOrEnd
)

// answerStreamFilter incrementally extracts and unescapes the top-level JSON "answer"
// string field from an LLM token stream, suppressing JSON framing, "tool_call" payloads,
// and "edits" arrays. If the model responds with plain non-JSON text, it transparently
// forwards chunks so streaming never stalls.
type answerStreamFilter struct {
	onDelta func(string) error

	mode       streamMode
	leadBuf    string
	inFenceHdr bool

	// JSON object scanner state
	expect         jsonExpect
	depth          int
	inString       bool
	strEsc         bool
	inKey          bool
	keyBuf         strings.Builder
	currentKey     string
	inAnswer       bool
	answerDone     bool
	ansEsc         bool
	unicodePending bool
	unicodeHex     [4]byte
	unicodeIdx     int
	highSurrogate  rune
}

func newAnswerStreamFilter(onDelta func(string) error) *answerStreamFilter {
	return &answerStreamFilter{
		onDelta: onDelta,
		mode:    modeUndecided,
		expect:  expectObjOpen,
	}
}

func (f *answerStreamFilter) Push(chunk string) error {
	if f == nil || f.onDelta == nil || chunk == "" {
		return nil
	}
	if f.mode == modePlain {
		return f.onDelta(chunk)
	}
	if f.mode == modeUndecided {
		return f.pushUndecided(chunk)
	}
	return f.pushJSON(chunk)
}

func (f *answerStreamFilter) pushUndecided(chunk string) error {
	f.leadBuf += chunk
	for len(f.leadBuf) > 0 {
		if f.inFenceHdr {
			nl := strings.IndexByte(f.leadBuf, '\n')
			if nl < 0 {
				return nil
			}
			f.leadBuf = f.leadBuf[nl+1:]
			f.inFenceHdr = false
			continue
		}
		trimmed := strings.TrimLeft(f.leadBuf, " \t\r\n")
		if trimmed == "" {
			// Keep whitespace buffered until we see the first meaningful byte.
			return nil
		}
		if strings.HasPrefix(trimmed, "```") {
			f.leadBuf = trimmed[3:]
			f.inFenceHdr = true
			continue
		}
		if trimmed == "`" || trimmed == "``" {
			// Wait for more bytes to decide if this is a ```json fence.
			f.leadBuf = trimmed
			return nil
		}
		if trimmed[0] == '{' {
			f.mode = modeJSON
			rem := trimmed
			f.leadBuf = ""
			return f.pushJSON(rem)
		}
		// Plain text fallback: emit everything buffered so far and pass through future chunks.
		f.mode = modePlain
		rem := f.leadBuf
		f.leadBuf = ""
		return f.onDelta(rem)
	}
	return nil
}

func (f *answerStreamFilter) pushJSON(chunk string) error {
	if f.answerDone {
		return nil
	}
	var out strings.Builder
	flushSurrogate := func() {
		if f.highSurrogate != 0 {
			out.WriteRune(f.highSurrogate)
			f.highSurrogate = 0
		}
	}

	for i := 0; i < len(chunk); i++ {
		b := chunk[i]

		if f.inAnswer {
			if f.unicodePending {
				f.unicodeHex[f.unicodeIdx] = b
				f.unicodeIdx++
				if f.unicodeIdx == 4 {
					f.unicodePending = false
					f.unicodeIdx = 0
					if v, err := strconv.ParseUint(string(f.unicodeHex[:]), 16, 32); err == nil {
						r := rune(v)
						if f.highSurrogate != 0 {
							if utf16.IsSurrogate(r) {
								out.WriteRune(utf16.DecodeRune(f.highSurrogate, r))
								f.highSurrogate = 0
							} else {
								flushSurrogate()
								out.WriteRune(r)
							}
						} else if r >= 0xD800 && r <= 0xDBFF {
							f.highSurrogate = r
						} else {
							out.WriteRune(r)
						}
					} else {
						flushSurrogate()
					}
				}
				continue
			}
			if f.ansEsc {
				f.ansEsc = false
				if b == 'u' {
					f.unicodePending = true
					f.unicodeIdx = 0
					continue
				}
				flushSurrogate()
				switch b {
				case '"', '\\', '/':
					out.WriteByte(b)
				case 'n':
					out.WriteByte('\n')
				case 'r':
					out.WriteByte('\r')
				case 't':
					out.WriteByte('\t')
				case 'b':
					out.WriteByte('\b')
				case 'f':
					out.WriteByte('\f')
				default:
					out.WriteByte(b)
				}
				continue
			}
			if b == '\\' {
				f.ansEsc = true
				continue
			}
			if b == '"' {
				flushSurrogate()
				f.inAnswer = false
				f.answerDone = true
				f.expect = expectCommaOrEnd
				break
			}
			flushSurrogate()
			out.WriteByte(b)
			continue
		}

		if f.inKey {
			if f.strEsc {
				f.strEsc = false
				f.keyBuf.WriteByte(b)
				continue
			}
			if b == '\\' {
				f.strEsc = true
				continue
			}
			if b == '"' {
				f.inKey = false
				f.currentKey = f.keyBuf.String()
				f.keyBuf.Reset()
				f.expect = expectColon
				continue
			}
			f.keyBuf.WriteByte(b)
			continue
		}

		if f.inString {
			if f.strEsc {
				f.strEsc = false
				continue
			}
			if b == '\\' {
				f.strEsc = true
				continue
			}
			if b == '"' {
				f.inString = false
				if f.depth == 1 && f.expect == expectValue {
					f.expect = expectCommaOrEnd
				}
			}
			continue
		}

		// Outside of any string literal.
		if isJSONSpace(b) {
			continue
		}
		if f.expect == expectObjOpen {
			if b == '{' {
				f.depth = 1
				f.expect = expectKeyOrEnd
			}
			continue
		}
		if f.depth == 1 {
			switch f.expect {
			case expectKeyOrEnd:
				if b == '"' {
					f.inKey = true
					f.keyBuf.Reset()
				} else if b == '}' {
					f.depth = 0
				}
			case expectColon:
				if b == ':' {
					f.expect = expectValue
				}
			case expectValue:
				switch b {
				case '"':
					if f.currentKey == "answer" {
						f.inAnswer = true
					} else {
						f.inString = true
					}
				case '{', '[':
					f.depth++
				case ',':
					f.expect = expectKeyOrEnd
				case '}':
					f.depth = 0
				}
			case expectCommaOrEnd:
				if b == ',' {
					f.expect = expectKeyOrEnd
				} else if b == '}' {
					f.depth = 0
				}
			}
			continue
		}

		// Inside nested object/array value (depth > 1), skip until returning to depth == 1.
		switch b {
		case '"':
			f.inString = true
		case '{', '[':
			f.depth++
		case '}', ']':
			f.depth--
			if f.depth == 1 {
				f.expect = expectCommaOrEnd
			}
		}
	}

	if out.Len() > 0 {
		return f.onDelta(out.String())
	}
	return nil
}

func isJSONSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n'
}

func formatToolStatus(name string, args map[string]any) string {
	switch name {
	case "read_chapter":
		if ch := strArg(args, "chapter"); ch != "" {
			return "正在读取第 " + ch + " 章正文…"
		}
		return "正在读取章节正文…"
	case "grep_novel":
		if q := strArg(args, "query"); q != "" {
			return "正在全文检索「" + trimRunes(q, 16) + "」…"
		}
		return "正在全文检索相关内容…"
	case "style_metrics":
		return "正在分析章节文风与节奏指标…"
	default:
		return "正在调用工具 " + name + "…"
	}
}
