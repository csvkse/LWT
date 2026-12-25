package ssrf

import "net/netip"

func netipFromSlice(ip []byte) (netip.Addr, bool) { return netip.AddrFromSlice(ip) }
