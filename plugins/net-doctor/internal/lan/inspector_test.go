package lan

import "testing"

func TestParseProcNetRouteAndARP(t *testing.T) {
	routeSample := `Iface	Destination	Gateway 	Flags	RefCnt	Use	Metric	Mask		MTU	Window	IRTT
eth0	00000000	010011AC	0003	0	0	0	00000000	0	0	0
eth0	000011AC	00000000	0001	0	0	0	0000FFFF	0	0	0
`
	routes := ParseProcNetRoute(routeSample)
	if len(routes) != 2 {
		t.Fatalf("expected 2 routes, got %d", len(routes))
	}
	if !routes[0].IsDefault || routes[0].Gateway != "172.17.0.1" {
		t.Fatalf("unexpected default route: %+v", routes[0])
	}

	arpSample := `IP address       HW type     Flags       HW address            Mask     Device
172.17.0.1       0x1         0x2         02:42:06:5d:32:48     *        eth0
172.17.0.99      0x1         0x2         02:42:06:5d:32:48     *        eth0
172.17.0.100     0x1         0x0         00:00:00:00:00:00     *        eth0
`
	neighbors := ParseProcNetARP(arpSample)
	if len(neighbors) != 2 {
		t.Fatalf("expected 2 complete neighbors, got %d", len(neighbors))
	}

	findings := AnalyzeNeighbors(neighbors, "172.17.0.1", map[string]string{"172.17.0.1": "aa:bb:cc:dd:ee:ff"})
	var sawDrift, sawDup bool
	for _, f := range findings {
		if f.Code == "gateway_mac_changed" && f.Severity == "critical" {
			sawDrift = true
		}
		if f.Code == "duplicate_mac" {
			sawDup = true
		}
	}
	if !sawDrift || !sawDup {
		t.Fatalf("expected gateway_mac_changed and duplicate_mac findings, got %+v", findings)
	}
}
