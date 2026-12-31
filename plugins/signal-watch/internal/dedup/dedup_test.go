package dedup

import "testing"

func TestNormalizeURLAndCanonicalKey(t *testing.T) {
	u1, d1 := NormalizeURL("HTTPS://Example.COM:443/News/Post/?b=2&utm_source=twitter&a=1&ref=hn#frag")
	u2, d2 := NormalizeURL("https://example.com/News/Post?a=1&b=2&fbclid=xyz")
	if u1 != u2 {
		t.Fatalf("normalized URLs differ: %q vs %q", u1, u2)
	}
	if d1 != "example.com" || d2 != "example.com" {
		t.Fatalf("unexpected domain: %q / %q", d1, d2)
	}
	if CanonicalKey("src-a", "", u1) != CanonicalKey("SRC-A", "", u2) {
		t.Fatalf("expected identical L1 canonical keys")
	}
}

func TestL2ContentSHA256(t *testing.T) {
	h1 := ContentSHA256("MCP Runtime v2.0 Released!", "  Reduced   latency by 40%. ")
	h2 := ContentSHA256("mcp runtime v2.0 released!", "reduced latency by 40%.")
	if h1 != h2 {
		t.Fatalf("expected identical L2 content hash for whitespace/case variants")
	}
	h3 := ContentSHA256("MCP Runtime v2.0 Released!", "Reduced latency by 50%.")
	if h1 == h3 {
		t.Fatalf("expected distinct L2 hash when body changes")
	}
}

func TestL3SimHashNearDuplicate(t *testing.T) {
	titleA := "Anthropic releases Claude 4 with native MCP tool orchestration and faster streaming"
	bodyA := "Today Anthropic announced Claude 4 featuring native Model Context Protocol support, improved reasoning benchmarks, and lower latency across enterprise workloads."
	titleB := "Anthropic releases Claude 4 with native MCP tool orchestration and faster streaming!"
	bodyB := "Today Anthropic announced Claude 4 featuring native Model Context Protocol support, improved reasoning benchmarks, and lower latency across enterprise workloads!"

	hA := SimHash64(titleA, bodyA)
	hB := SimHash64(titleB, bodyB)
	dist := HammingDistance(hA, hB)
	if dist > 3 {
		t.Fatalf("expected near-duplicate Hamming distance <= 3, got %d", dist)
	}

	bandsA := SimHashBands(hA)
	bandsB := SimHashBands(hB)
	matchedBand := false
	for i := 0; i < 4; i++ {
		if bandsA[i] == bandsB[i] {
			matchedBand = true
			break
		}
	}
	if !matchedBand {
		t.Fatalf("expected pigeonhole guarantee: >=1 matching 16-bit band for Hamming=%d", dist)
	}

	// Unrelated article should have large Hamming distance.
	hOther := SimHash64("Linux kernel 6.14 scheduler patches for RISC-V embedded boards", "Completely unrelated kernel driver subsystem update for ARM and RISC-V timer interrupts.")
	if d := HammingDistance(hA, hOther); d <= 3 {
		t.Fatalf("expected unrelated text to have Hamming > 3, got %d", d)
	}
}
