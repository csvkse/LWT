//go:build linux

package rawsock

import (
	"encoding/binary"
	"net"
	"testing"
)

func TestICMPChecksumAndEcho(t *testing.T) {
	pkt := BuildICMPEcho(0x1234, 1, 16)
	if len(pkt) != 24 {
		t.Fatalf("expected 24 bytes, got %d", len(pkt))
	}
	if ICMPChecksum(pkt) != 0 {
		t.Fatalf("expected verified checksum 0, got 0x%x", ICMPChecksum(pkt))
	}
}

func TestARPFrameBuildAndParse(t *testing.T) {
	mac, _ := net.ParseMAC("02:00:5e:10:00:03")
	req, err := BuildARPRequest(mac, net.IPv4(192, 0, 2, 70), net.IPv4(192, 0, 2, 1))
	if err != nil {
		t.Fatal(err)
	}
	if len(req) != 42 || binary.BigEndian.Uint16(req[12:14]) != ethPArp {
		t.Fatalf("invalid ARP request frame")
	}
	// Convert to reply
	reply := make([]byte, len(req))
	copy(reply, req)
	binary.BigEndian.PutUint16(reply[20:22], arpOpReply)
	ip, gotMAC, ok := ParseARPReply(reply)
	if !ok || ip != "192.0.2.70" || gotMAC != "02:00:5e:10:00:03" {
		t.Fatalf("unexpected ARP reply parse: ok=%v ip=%s mac=%s", ok, ip, gotMAC)
	}
}

func TestExpandPrivateCIDRGuard(t *testing.T) {
	if _, err := ExpandPrivateCIDR("10.0.0.0/8"); err == nil {
		t.Fatalf("expected /8 to be rejected")
	}
	if _, err := ExpandPrivateCIDR("8.8.8.0/24"); err == nil {
		t.Fatalf("expected public CIDR to be rejected")
	}
	ips, err := ExpandPrivateCIDR("192.168.1.0/24")
	if err != nil || len(ips) != 254 {
		t.Fatalf("expected 254 usable hosts in /24, got %d err=%v", len(ips), err)
	}
}

func TestDHCPBuildAndParseOffer(t *testing.T) {
	mac, _ := net.ParseMAC("02:00:5e:10:00:03")
	disc := BuildDHCPDiscover(mac, 0xAABBCCDD)
	if disc[0] != 1 || binary.BigEndian.Uint32(disc[236:240]) != dhcpMagic {
		t.Fatalf("invalid DHCPDISCOVER packet")
	}
	offer := make([]byte, 240)
	offer[0] = 2 // BOOTREPLY
	binary.BigEndian.PutUint32(offer[4:8], 0xAABBCCDD)
	copy(offer[16:20], []byte{192, 0, 2, 123})
	binary.BigEndian.PutUint32(offer[236:240], dhcpMagic)
	offer = append(offer, 53, 1, 2)               // DHCPOFFER
	offer = append(offer, 54, 4, 192, 0, 2, 1)    // server id
	offer = append(offer, 3, 4, 192, 0, 2, 1)     // router
	offer = append(offer, 6, 4, 198, 51, 100, 53) // DNS
	offer = append(offer, 51, 4, 0, 0, 0x0e, 0x10) // 3600s
	offer = append(offer, 255)
	info, ok := ParseDHCPOffer(offer, 0xAABBCCDD)
	if !ok || info.ServerIP != "192.0.2.1" || info.OfferedIP != "192.0.2.123" || info.LeaseSec != 3600 {
		t.Fatalf("unexpected DHCPOFFER parse: ok=%v info=%+v", ok, info)
	}
}
