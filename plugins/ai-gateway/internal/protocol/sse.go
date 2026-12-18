package protocol

import (
	"bufio"
	"bytes"
	"io"
	"strings"
)

// SSEEvent is one dispatched Server-Sent Event.
type SSEEvent struct {
	Event string
	Data  string
	ID    string
}

// IncrementalParser accepts arbitrary chunk splits and emits complete events.
type IncrementalParser struct {
	buf   []byte
	event string
	data  []string
	id    string
}

func (p *IncrementalParser) Feed(chunk []byte) []SSEEvent {
	p.buf = append(p.buf, chunk...)
	var out []SSEEvent
	for {
		idx := bytes.IndexByte(p.buf, '\n')
		if idx < 0 {
			break
		}
		line := string(p.buf[:idx])
		p.buf = p.buf[idx+1:]
		if ev, ok := p.line(strings.TrimSuffix(line, "\r")); ok {
			out = append(out, ev)
		}
	}
	return out
}

func (p *IncrementalParser) Flush() []SSEEvent {
	var out []SSEEvent
	if len(p.buf) > 0 {
		line := strings.TrimSuffix(string(p.buf), "\r")
		p.buf = nil
		if ev, ok := p.line(line); ok {
			out = append(out, ev)
		}
	}
	if ev, ok := p.dispatch(); ok {
		out = append(out, ev)
	}
	return out
}

func (p *IncrementalParser) line(line string) (SSEEvent, bool) {
	if line == "" {
		return p.dispatch()
	}
	if strings.HasPrefix(line, ":") {
		return SSEEvent{}, false
	}
	field, value := line, ""
	if i := strings.IndexByte(line, ':'); i >= 0 {
		field = line[:i]
		value = line[i+1:]
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
	}
	switch field {
	case "event":
		p.event = value
	case "data":
		p.data = append(p.data, value)
	case "id":
		p.id = value
	}
	return SSEEvent{}, false
}

func (p *IncrementalParser) dispatch() (SSEEvent, bool) {
	if len(p.data) == 0 && p.event == "" {
		p.id = ""
		return SSEEvent{}, false
	}
	ev := SSEEvent{Event: p.event, Data: strings.Join(p.data, "\n"), ID: p.id}
	p.event = ""
	p.data = nil
	p.id = ""
	return ev, true
}

// Reader is a synchronous SSE reader over an io.Reader.
type Reader struct {
	br      *bufio.Reader
	event   string
	data    []string
	id      string
	eofDone bool
}

func NewReader(r io.Reader) *Reader {
	return &Reader{br: bufio.NewReaderSize(r, 32*1024)}
}

func (r *Reader) Next() (SSEEvent, error) {
	for {
		line, err := r.br.ReadString('\n')
		if err != nil {
			if err == io.EOF {
				if line != "" {
					if ev, ok := r.processLine(strings.TrimSuffix(line, "\r")); ok {
						return ev, nil
					}
				}
				if !r.eofDone {
					r.eofDone = true
					if ev, ok := r.dispatch(); ok {
						return ev, nil
					}
				}
				return SSEEvent{}, io.EOF
			}
			return SSEEvent{}, err
		}
		if ev, ok := r.processLine(strings.TrimSuffix(line, "\n")); ok {
			return ev, nil
		}
	}
}

func (r *Reader) processLine(line string) (SSEEvent, bool) {
	line = strings.TrimSuffix(line, "\r")
	if line == "" {
		return r.dispatch()
	}
	if strings.HasPrefix(line, ":") {
		return SSEEvent{}, false
	}
	field, value := line, ""
	if i := strings.IndexByte(line, ':'); i >= 0 {
		field = line[:i]
		value = line[i+1:]
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
	}
	switch field {
	case "event":
		r.event = value
	case "data":
		r.data = append(r.data, value)
	case "id":
		r.id = value
	}
	return SSEEvent{}, false
}

func (r *Reader) dispatch() (SSEEvent, bool) {
	if len(r.data) == 0 && r.event == "" {
		r.id = ""
		return SSEEvent{}, false
	}
	ev := SSEEvent{Event: r.event, Data: strings.Join(r.data, "\n"), ID: r.id}
	r.event = ""
	r.data = nil
	r.id = ""
	return ev, true
}

// FormatSSE renders one SSE frame with proper multi-line data handling.
func FormatSSE(event string, data []byte) []byte {
	var b bytes.Buffer
	if event != "" {
		b.WriteString("event: ")
		b.WriteString(event)
		b.WriteByte('\n')
	}
	lines := strings.Split(string(data), "\n")
	for _, line := range lines {
		b.WriteString("data: ")
		b.WriteString(line)
		b.WriteByte('\n')
	}
	b.WriteByte('\n')
	return b.Bytes()
}

func WriteSSE(w Writer, event string, data []byte) error {
	_, err := w.Write(FormatSSE(event, data))
	return err
}

func WriteComment(w Writer, comment string) error {
	_, err := w.Write([]byte(": " + comment + "\n\n"))
	return err
}
