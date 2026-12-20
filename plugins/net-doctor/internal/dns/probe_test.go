package dns

import (
	"encoding/binary"
	"testing"

	"linuxwebtool.local/net-doctor/internal/model"
)

func TestBuildAndParseDNSResponse(t *testing.T) {
	txID, q, err := BuildQuery("api.openai.com", 1)
	if err != nil {
		t.Fatalf("BuildQuery failed: %v", err)
	}
	if len(q) < 12 {
		t.Fatalf("query too short: %d", len(q))
	}

	// Build matching synthetic response with pointer compression to question name (0xC00C).
	resp := make([]byte, len(q))
	copy(resp, q)
	binary.BigEndian.PutUint16(resp[2:4], 0x8180) // QR=1, RD=1, RA=1, NOERROR
	binary.BigEndian.PutUint16(resp[6:8], 1)      // ANCOUNT=1
	ans := []byte{
		0xC0, 0x0C, // name pointer
		0x00, 0x01, // A
		0x00, 0x01, // IN
		0x00, 0x00, 0x00, 0xF6, // TTL=246
		0x00, 0x04, // RDLEN=4
		31, 13, 91, 33,
	}
	resp = append(resp, ans...)

	rcode, ips, ttl, err := ParseResponse(resp, txID)
	if err != nil {
		t.Fatalf("ParseResponse failed: %v", err)
	}
	if rcode != 0 || ttl != 246 || len(ips) != 1 || ips[0] != "31.13.91.33" {
		t.Fatalf("unexpected parse result: rcode=%d ttl=%d ips=%v", rcode, ttl, ips)
	}
}

func TestClassifyPollutionAndNXDOMAINHijack(t *testing.T) {
	polluted := model.DNSDomainAudit{
		Domain: "api.openai.com",
		Plain:  []model.DNSQueryResult{{Resolver: "8.8.8.8", RCode: 0, IPs: []string{"31.13.91.33"}}},
		DoH:    []model.DNSQueryResult{{Resolver: "1.1.1.1", RCode: 0, IPs: []string{"172.66.0.243"}}},
	}
	classifyAudit(&polluted, false)
	if polluted.Status != "polluted_suspect" {
		t.Fatalf("expected polluted_suspect, got %s", polluted.Status)
	}

	hijack := model.DNSDomainAudit{
		Domain: "random-123.invalid",
		Plain:  []model.DNSQueryResult{{Resolver: "192.168.1.1", RCode: 0, IPs: []string{"1.2.3.4"}}},
	}
	classifyAudit(&hijack, true)
	if hijack.Status != "nxdomain_hijacked" {
		t.Fatalf("expected nxdomain_hijacked, got %s", hijack.Status)
	}

	clean := model.DNSDomainAudit{
		Domain: "random-123.invalid",
		Plain:  []model.DNSQueryResult{{Resolver: "8.8.8.8", RCode: 3}},
	}
	classifyAudit(&clean, true)
	if clean.Status != "consistent" {
		t.Fatalf("expected consistent, got %s", clean.Status)
	}
}
