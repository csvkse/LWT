package cache

import (
	"bytes"
	"errors"
	"testing"
	"time"
)

func TestCachePutOpenEvict(t *testing.T) {
	dir := t.TempDir()
	c, err := New(dir, 2<<20)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	c.WithClock(func() time.Time { return now })
	id := func(ch byte) string {
		b := bytes.Repeat([]byte{ch}, 64)
		return string(b)
	}
	big := bytes.Repeat([]byte{1}, 800*1024)
	for i, ch := range []byte("abc") {
		now = now.Add(time.Second)
		if err := c.Put(id(ch), big, Entry{Voice: string(ch), DurationMs: int64(i)}); err != nil {
			t.Fatalf("put %c: %v", ch, err)
		}
	}
	st := c.Stats()
	if st.Entries > 2 || st.Bytes > st.MaxBytes {
		t.Fatalf("limits not enforced: %+v", st)
	}
	// Oldest (a) must have been evicted.
	if c.Has(id('a')) {
		t.Fatalf("oldest entry not evicted")
	}
	now = now.Add(time.Second)
	if _, err := c.Get(id('b')); err != nil {
		t.Fatalf("b missing: %v", err)
	}
	// Touch c then add d; b was touched more recently than c? b touched last, so c evicted.
	now = now.Add(time.Second)
	if err := c.Put(id('d'), big, Entry{}); err != nil {
		t.Fatal(err)
	}
	if c.Has(id('c')) || !c.Has(id('b')) {
		t.Fatalf("LRU order not respected: b=%v c=%v", c.Has(id('b')), c.Has(id('c')))
	}
	// Oversized single item rejected.
	if err := c.Put(id('e'), bytes.Repeat([]byte{1}, 3<<20), Entry{}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("expected ErrTooLarge, got %v", err)
	}
	// Invalid ids rejected.
	if err := c.Put("../x", []byte("x"), Entry{}); err == nil {
		t.Fatalf("invalid id accepted")
	}
	if _, err := c.Get("../../etc/passwd"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("path traversal not rejected: %v", err)
	}
	removed, freed, err := c.Clear()
	if err != nil || removed == 0 || freed == 0 {
		t.Fatalf("clear: %d %d %v", removed, freed, err)
	}
	if c.Stats().Entries != 0 {
		t.Fatalf("cache not empty after clear")
	}
}
