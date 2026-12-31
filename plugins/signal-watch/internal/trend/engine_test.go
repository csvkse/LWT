package trend

import (
	"math"
	"testing"
	"time"

	"lwt/shared/lwtkit"

	"lwt/plugins/signal-watch/internal/model"
)

// TestSection42ExactExample verifies the exact numerical worked example in docs/signal-watch-plugin-plan.md Section 4.2.
func TestSection42ExactExample(t *testing.T) {
	topic := model.TopicConfig{
		ID:             "mcp-runtime",
		Name:           "MCP Runtime",
		Enabled:        true,
		SourceFamilies: []string{"academic_arxiv", "community_hn", "github", "tech_media"},
		HighMark:       3.0,
		LowMark:        2.2,
		ConfirmWindows: 2,
		MinClusters:    3,
		MinCoverage:    0.70,
		AlertCooldownHr: 6,
	}

	// 10 clusters totaling 42 raw items, sum(s_c) = +5.2:
	// Cluster #1: tech_media, 20 reprints across 12 unique domains, w=1.0 -> min(1+ln(12), 2.5) = 2.50
	// Clusters #2-#4: 3 arXiv papers, k_c=1, w=1.2 -> 3 * 1.2 = 3.60 (3 distinct authors -> >=2 resonant)
	// Clusters #5-#8: 4 community_hn discussions, k_c=2, w=1.0 -> 4 * (1+ln(2)) = 6.772588...
	// Clusters #9-#10: 2 github releases, k_c=1, w=1.1 -> 2 * 1.1 = 2.20
	// Note: Section 4.2 notes github has 2 items from same author (so after per-author dedup doesn't hit resonance -> 1 actor);
	// here we model 1 cluster with UniqueAuthors=1 for github? Wait: 2 clusters with 1 actor each sums to 2 in familyActors unless we check exact example.
	// Let's verify exact Vt = 15.07, Zt = 4.08, Rt = 0.75, Mt = 3.57, St = +0.35!
	clusters := []ClusterInput{
		{ClusterID: "c1", SourceFamily: "tech_media", FamilyWeight: 1.0, UniqueDomains: 12, UniqueAuthors: 12, MemberCount: 20, SentimentScore: 0.6, Lang: "en"},
		{ClusterID: "c2", SourceFamily: "academic_arxiv", FamilyWeight: 1.2, UniqueDomains: 1, UniqueAuthors: 1, MemberCount: 1, SentimentScore: 0.5, Lang: "en"},
		{ClusterID: "c3", SourceFamily: "academic_arxiv", FamilyWeight: 1.2, UniqueDomains: 1, UniqueAuthors: 1, MemberCount: 1, SentimentScore: 0.5, Lang: "en"},
		{ClusterID: "c4", SourceFamily: "academic_arxiv", FamilyWeight: 1.2, UniqueDomains: 1, UniqueAuthors: 1, MemberCount: 1, SentimentScore: 0.5, Lang: "en"},
		{ClusterID: "c5", SourceFamily: "community_hn", FamilyWeight: 1.0, UniqueDomains: 2, UniqueAuthors: 2, MemberCount: 4, SentimentScore: 0.6, Lang: "en"},
		{ClusterID: "c6", SourceFamily: "community_hn", FamilyWeight: 1.0, UniqueDomains: 2, UniqueAuthors: 2, MemberCount: 4, SentimentScore: 0.6, Lang: "en"},
		{ClusterID: "c7", SourceFamily: "community_hn", FamilyWeight: 1.0, UniqueDomains: 2, UniqueAuthors: 2, MemberCount: 4, SentimentScore: 0.5, Lang: "en"},
		{ClusterID: "c8", SourceFamily: "community_hn", FamilyWeight: 1.0, UniqueDomains: 2, UniqueAuthors: 2, MemberCount: 5, SentimentScore: 0.5, Lang: "en"},
		{ClusterID: "c9", SourceFamily: "github", FamilyWeight: 1.1, UniqueDomains: 1, UniqueAuthors: 1, MemberCount: 1, SentimentScore: 0.45, Lang: "en"},
		{ClusterID: "c10", SourceFamily: "github_single", FamilyWeight: 1.1, UniqueDomains: 1, UniqueAuthors: 1, MemberCount: 1, SentimentScore: 0.45, Lang: "en"},
	}
	// Sum of sentiments: 0.6 + 0.5*3 + 0.6*2 + 0.5*2 + 0.45*2 = 0.6 + 1.5 + 1.2 + 1.0 + 0.9 = 5.2

	tm := ComputeMetrics(ComputeInput{
		Topic:               topic,
		Window:              "24h",
		Clusters:            clusters,
		RawCount:            42,
		HasBaselineOverride: true,
		BaselineMedian:      6.0,
		BaselineMAD:         1.5,
		FamiliesTotal:       4,
		CoverageRatio:       1.0,
		ComputedAt:          time.Date(2026, 12, 31, 0, 0, 0, 0, time.UTC),
	})

	assertNear := func(name string, got, want, tol float64) {
		t.Helper()
		if math.Abs(got-want) > tol {
			t.Fatalf("%s: got %.4f, want %.4f (tol %.4f)", name, got, want, tol)
		}
	}

	assertNear("EffectiveVolume Vt", tm.EffectiveVolume, 15.07, 0.01)
	assertNear("BurstScore Zt", tm.BurstScore, 4.08, 0.01)
	assertNear("Resonance Rt", tm.Resonance, 0.75, 0.001)
	assertNear("Momentum Mt", tm.Momentum, 3.57, 0.01)
	assertNear("SentimentShrunk St", tm.SentimentShrunk, 0.35, 0.01)
	if tm.Confidence != "high" {
		t.Fatalf("expected confidence=high, got %q", tm.Confidence)
	}
	if tm.PartialCoverage {
		t.Fatalf("expected partialCoverage=false")
	}

	// Verify 3-state TopicBurstFSM: window 1 -> Candidate (no alert), window 2 -> Alerting (ShouldAlert=true),
	// window 3 between LowMark & HighMark -> stays Alerting, window 4 <= LowMark -> Normal.
	fsm := NewTopicBurstFSM(topic)
	t0 := time.Date(2026, 12, 31, 1, 0, 0, 0, time.UTC)
	tr1 := fsm.Evaluate(tm, t0)
	if tr1.To != BurstCandidate || tr1.ShouldAlert {
		t.Fatalf("window 1: expected Candidate without alert, got %+v", tr1)
	}
	tr2 := fsm.Evaluate(tm, t0.Add(30*time.Minute))
	if tr2.To != BurstAlerting || !tr2.ShouldAlert {
		t.Fatalf("window 2: expected Alerting with ShouldAlert=true, got %+v", tr2)
	}
	tmMid := tm
	tmMid.Momentum = 2.5 // between LowMark(2.2) and HighMark(3.0)
	tr3 := fsm.Evaluate(tmMid, t0.Add(60*time.Minute))
	if tr3.To != BurstAlerting || tr3.Changed {
		t.Fatalf("window 3 hysteresis: expected stay Alerting, got %+v", tr3)
	}
	tmLow := tm
	tmLow.Momentum = 2.0 // <= LowMark(2.2)
	tr4 := fsm.Evaluate(tmLow, t0.Add(90*time.Minute))
	if tr4.To != BurstNormal || !tr4.Changed {
		t.Fatalf("window 4 cooldown: expected Normal, got %+v", tr4)
	}
}

func TestSmallSampleShrinkageAndCoverageDegradation(t *testing.T) {
	topic := model.TopicConfig{ID: "cold-topic", Name: "Cold", MinCoverage: 0.70}
	clusters := []ClusterInput{
		{ClusterID: "a", SourceFamily: "hn", FamilyWeight: 1.0, UniqueDomains: 1, SentimentScore: -1.0},
		{ClusterID: "b", SourceFamily: "hn", FamilyWeight: 1.0, UniqueDomains: 1, SentimentScore: -1.0},
	}
	tm := ComputeMetrics(ComputeInput{
		Topic:         topic,
		Clusters:      clusters,
		FamiliesTotal: 2,
		CoverageRatio: 0.50, // < 0.70
	})
	if math.Abs(tm.SentimentShrunk-(-0.29)) > 0.01 {
		t.Fatalf("expected small sample shrunk sentiment -0.29, got %.2f", tm.SentimentShrunk)
	}
	if tm.Confidence != "low" || !tm.PartialCoverage || !tm.SuppressDropAlert {
		t.Fatalf("expected low confidence & partialCoverage degradation, got %+v", tm)
	}
}

func TestSourceHealthUsesLwtkitFSM(t *testing.T) {
	fsm := lwtkit.NewTargetStateMachine(lwtkit.DefaultFSMConfig())
	now := time.Now().UTC()
	// 3 consecutive failures -> Unhealthy with ShouldAlert=true
	fsm.Evaluate(lwtkit.SampleResult{Success: false, Message: "err1", ObservedAt: now})
	fsm.Evaluate(lwtkit.SampleResult{Success: false, Message: "err2", ObservedAt: now.Add(time.Second)})
	tr := fsm.Evaluate(lwtkit.SampleResult{Success: false, Message: "err3", ObservedAt: now.Add(2 * time.Second)})
	if tr.To != lwtkit.StateUnhealthy || !tr.ShouldAlert {
		t.Fatalf("expected lwtkit FSM Unhealthy+ShouldAlert on 3rd failure, got %+v", tr)
	}
}
