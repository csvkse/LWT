package main

import "testing"

func TestSampleOOPAdapterHandle(t *testing.T) {
	if resp := handle(request{Op: "health"}); resp["ok"] != true {
		t.Fatalf("expected health ok, got %+v", resp)
	}
	if resp := handle(request{Op: "search", Query: &query{Keyword: "样例"}}); resp["ok"] != true {
		t.Fatalf("expected search ok, got %+v", resp)
	}
	if resp := handle(request{Op: "detail", ExternalID: "oop-demo-1"}); resp["ok"] != true {
		t.Fatalf("expected detail ok, got %+v", resp)
	}
	if resp := handle(request{Op: "resolve", ExternalID: "oop-demo-1"}); resp["ok"] != true {
		t.Fatalf("expected resolve ok, got %+v", resp)
	}
}
