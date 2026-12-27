package session

import "testing"

func TestTargetedDelivery(t *testing.T) {
	s, _ := New("a", "read_only", "", "")
	if s.Dispatch("a", nil) != "no_controller" {
		t.Fatal("no subscriber")
	}
	first, _ := s.Subscribe()
	last, _ := s.Subscribe()
	for i := 0; i < cap(last.Events); i++ {
		last.Events <- Event{}
	}
	if s.Dispatch("a", nil) != "queue_full" || len(first.Events) != 0 {
		t.Fatal("must not fall back to stale connection")
	}
	<-last.Events
	if s.Dispatch("a", nil) != "queued" {
		t.Fatal("delivery")
	}
	s.Takeover("b")
	if s.Dispatch("a", nil) == "queued" {
		t.Fatal("old lease")
	}
}
