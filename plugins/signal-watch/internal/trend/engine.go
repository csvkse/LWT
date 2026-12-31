package trend

import (
	"math"
	"sort"
	"strings"
	"sync"
	"time"

	"lwt/plugins/signal-watch/internal/model"
)

const (
	DefaultKappa            = 2.5
	DefaultSigmaMin         = 2.0
	DefaultPriorStrengthM   = 5.0
	DefaultPriorSentimentS0 = 0.0
	MADScaleFactor          = 1.4826
)

// ClusterInput represents one deduplicated event cluster for metric computation.
type ClusterInput struct {
	ClusterID       string
	SourceFamily    string
	FamilyWeight    float64 // [0.5, 1.5]
	UniqueDomains   int
	UniqueAuthors   int
	MemberCount     int
	SentimentScore  float64 // [-1, 1]
	Lang            string
	EvidenceQuote   string
}

// ComputeInput bundles all inputs needed for reproducible Section 4.1 metric evaluation.
type ComputeInput struct {
	Topic               model.TopicConfig
	Window              string
	Clusters            []ClusterInput
	RawCount            int
	HistoricalVolumes   []float64 // Past 14-day effective volumes (optional if BaselineOverride set)
	HasBaselineOverride bool
	BaselineMedian      float64
	BaselineMAD         float64
	FamiliesTotal       int
	CoverageRatio       float64
	SentimentMethod     string
	ComputedAt          time.Time
}

// ComputeMetrics calculates Vt, Zt, Rt, St^shrunk, Mt, confidence, and coverage degradation per Section 4.1.
func ComputeMetrics(in ComputeInput) model.TrendMetrics {
	now := in.ComputedAt
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if in.Window == "" {
		in.Window = "24h"
	}
	if in.SentimentMethod == "" {
		in.SentimentMethod = "lexicon"
	}

	// 1. Effective Volume Vt = sum_{c} w_c * min(1 + ln(k_c), kappa)
	var vt float64
	var sentSum float64
	langBreakdown := map[string]int{}
	var quotes []string

	// Track per-family effective authors/domains for cross-source resonance Rt
	familyActors := map[string]int{}

	for _, c := range in.Clusters {
		w := c.FamilyWeight
		if w <= 0 {
			w = 1.0
		}
		k := c.UniqueDomains
		if k < 1 {
			k = 1
		}
		damped := math.Min(1.0+math.Log(float64(k)), DefaultKappa)
		vt += w * damped
		sentSum += clamp(c.SentimentScore, -1.0, 1.0)
		if c.Lang != "" {
			langBreakdown[c.Lang] += maxInt(1, c.MemberCount)
		}
		if c.EvidenceQuote != "" && len(quotes) < 5 {
			quotes = append(quotes, c.EvidenceQuote)
		}
		actors := maxInt(c.UniqueDomains, c.UniqueAuthors)
		if actors < 1 {
			actors = 1
		}
		familyActors[c.SourceFamily] += actors
	}

	// 2. Robust Burst Score Zt = (Vt - median) / max(1.4826 * MAD, sigma_min)
	var med, mad float64
	if in.HasBaselineOverride {
		med = in.BaselineMedian
		mad = in.BaselineMAD
	} else {
		med, mad = MedianAndMAD(in.HistoricalVolumes)
	}
	robustSigma := math.Max(MADScaleFactor*mad, DefaultSigmaMin)
	zt := (vt - med) / robustSigma

	// 3. Cross-Source Resonance Rt = F_hit / F_total (each family needs >= 2 independent authors/domains)
	fTotal := in.FamiliesTotal
	if fTotal <= 0 {
		fTotal = len(in.Topic.SourceFamilies)
	}
	if fTotal <= 0 {
		fTotal = maxInt(1, len(familyActors))
	}
	fHit := 0
	for _, cnt := range familyActors {
		if cnt >= 2 {
			fHit++
		}
	}
	if fHit > fTotal {
		fHit = fTotal
	}
	rt := float64(fHit) / float64(fTotal)

	// 4. Bayesian Shrunk Net Sentiment St^shrunk = (sum(s_c) + m * s_0) / (n + m)
	n := len(in.Clusters)
	var sRaw float64
	if n > 0 {
		sRaw = sentSum / float64(n)
	}
	sShrunk := (sentSum + DefaultPriorStrengthM*DefaultPriorSentimentS0) / (float64(n) + DefaultPriorStrengthM)

	// 5. Trend Momentum Mt = max(0, Zt) * (0.5 + 0.5 * Rt)
	mt := math.Max(0, zt) * (0.5 + 0.5*rt)

	// Confidence & coverage bias guards
	cov := in.CoverageRatio
	if cov < 0 {
		cov = 0
	}
	if cov > 1 {
		cov = 1
	}
	minCov := in.Topic.MinCoverage
	if minCov <= 0 {
		minCov = 0.70
	}
	partialCov := cov < minCov

	confidence := "high"
	if n < 3 || partialCov {
		confidence = "low"
	} else if n < 6 {
		confidence = "medium"
	}

	rawCount := in.RawCount
	if rawCount < n {
		rawCount = n
	}

	return model.TrendMetrics{
		TopicID:           in.Topic.ID,
		TopicName:         in.Topic.Name,
		Window:            in.Window,
		ComputedAt:        now,
		Timezone:          "UTC",
		RawCount:          rawCount,
		ClusterCount:      n,
		SampleClusters:    n,
		EffectiveVolume:   round2(vt),
		BaselineMedian:    round2(med),
		BaselineMAD:       round2(mad),
		BurstScore:        round2(zt),
		Resonance:         round2(rt),
		FamiliesHit:       fHit,
		FamiliesTotal:     fTotal,
		Momentum:          round2(mt),
		SentimentRaw:      round2(sRaw),
		SentimentShrunk:   round2(sShrunk),
		SentimentMethod:   in.SentimentMethod,
		EvidenceQuotes:    quotes,
		CoverageRatio:     round2(cov),
		PartialCoverage:   partialCov,
		Confidence:        confidence,
		LangBreakdown:     langBreakdown,
		SuppressDropAlert: partialCov,
	}
}

// MedianAndMAD computes the sample median and median absolute deviation.
func MedianAndMAD(vals []float64) (float64, float64) {
	if len(vals) == 0 {
		return 0, 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	med := sortedMedian(cp)
	devs := make([]float64, len(cp))
	for i, v := range cp {
		devs[i] = math.Abs(v - med)
	}
	sort.Float64s(devs)
	return med, sortedMedian(devs)
}

func sortedMedian(sorted []float64) float64 {
	n := len(sorted)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return sorted[n/2]
	}
	return (sorted[n/2-1] + sorted[n/2]) / 2.0
}

// BuildClustersFromItems aggregates raw SignalItems into deduplicated ClusterInputs with per-author caps.
func BuildClustersFromItems(items []model.SignalItem, topic model.TopicConfig, familyWeights map[string]float64) ([]ClusterInput, int) {
	type acc struct {
		clusterID string
		family    string
		weight    float64
		domains   map[string]bool
		authors   map[string]bool
		members   int
		sentSum   float64
		lang      string
		quote     string
	}
	byCluster := map[string]*acc{}
	matchedRaw := 0

	for _, it := range items {
		if !matchesTopic(it, topic) {
			continue
		}
		matchedRaw++
		cid := it.Dedup.ClusterID
		if cid == "" {
			cid = it.ItemID
		}
		a, ok := byCluster[cid]
		if !ok {
			w := familyWeights[it.SourceFamily]
			if w <= 0 {
				w = 1.0
			}
			a = &acc{
				clusterID: cid,
				family:    it.SourceFamily,
				weight:    w,
				domains:   map[string]bool{},
				authors:   map[string]bool{},
				lang:      it.Lang,
				quote:     it.Title,
			}
			byCluster[cid] = a
		}
		if it.Domain != "" {
			a.domains[it.Domain] = true
		}
		for _, au := range it.Authors {
			if strings.TrimSpace(au) != "" {
				a.authors[strings.ToLower(strings.TrimSpace(au))] = true
			}
		}
		a.members++
		a.sentSum += LexiconSentiment(it.Title + " " + it.Summary)
	}

	out := make([]ClusterInput, 0, len(byCluster))
	for _, a := range byCluster {
		out = append(out, ClusterInput{
			ClusterID:      a.clusterID,
			SourceFamily:   a.family,
			FamilyWeight:   a.weight,
			UniqueDomains:  maxInt(1, len(a.domains)),
			UniqueAuthors:  maxInt(1, len(a.authors)),
			MemberCount:    a.members,
			SentimentScore: a.sentSum / float64(maxInt(1, a.members)),
			Lang:           a.lang,
			EvidenceQuote:  a.quote,
		})
	}
	return out, matchedRaw
}

func matchesTopic(it model.SignalItem, topic model.TopicConfig) bool {
	if len(topic.Categories) > 0 {
		catOK := false
		for _, c := range topic.Categories {
			if c == it.Category {
				catOK = true
				break
			}
		}
		if !catOK {
			return false
		}
	}
	if len(topic.Keywords) == 0 {
		return true
	}
	hay := strings.ToLower(it.Title + " " + it.Summary)
	for _, kw := range topic.Keywords {
		if strings.Contains(hay, strings.ToLower(strings.TrimSpace(kw))) {
			return true
		}
	}
	return false
}

// Technical-domain-aware 0-token lexicon sentiment (exempts terms like "kill process", "zero-day fix").
var (
	posWords = []string{"breakthrough", "release", "faster", "improved", "open-source", "open source", "milestone", "stable", "great", "突破", "发布", "提速", "优化", "开源", "领先"}
	negWords = []string{"outage", "breach", "vulnerability", "exploit", "regression", "lawsuit", "crash", "deprecated", "故障", "漏洞", "崩了", "回退", "泄露", "停服"}
	exemptions = []string{"kill process", "zero-day fix", "patch vulnerability", "fix crash", "修复漏洞", "修复崩溃"}
)

func LexiconSentiment(text string) float64 {
	low := strings.ToLower(text)
	for _, ex := range exemptions {
		low = strings.ReplaceAll(low, ex, " ")
	}
	pos, neg := 0, 0
	for _, w := range posWords {
		if strings.Contains(low, w) {
			pos++
		}
	}
	for _, w := range negWords {
		if strings.Contains(low, w) {
			neg++
		}
	}
	if pos == 0 && neg == 0 {
		return 0
	}
	return clamp(float64(pos-neg)/float64(pos+neg), -1.0, 1.0)
}

// --- TopicBurstFSM: independent 3-state hysteresis confirmation machine (R2) ---

type BurstState string

const (
	BurstNormal    BurstState = "Normal"
	BurstCandidate BurstState = "Candidate"
	BurstAlerting  BurstState = "Alerting"
)

type BurstTransition struct {
	From        BurstState
	To          BurstState
	Changed     bool
	ShouldAlert bool
	Reason      string
}

type TopicBurstFSM struct {
	mu             sync.Mutex
	state          BurstState
	highMark       float64
	lowMark        float64
	confirmWindows int
	minClusters    int
	minCoverage    float64
	alertCooldown  time.Duration
	confirmCount   int
	lastAlertAt    time.Time
}

func NewTopicBurstFSM(cfg model.TopicConfig) *TopicBurstFSM {
	cfg.NormalizeDefaults()
	return &TopicBurstFSM{
		state:          BurstNormal,
		highMark:       cfg.HighMark,
		lowMark:        cfg.LowMark,
		confirmWindows: cfg.ConfirmWindows,
		minClusters:    cfg.MinClusters,
		minCoverage:    cfg.MinCoverage,
		alertCooldown:  time.Duration(cfg.AlertCooldownHr) * time.Hour,
	}
}

func (f *TopicBurstFSM) State() BurstState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.state
}

func (f *TopicBurstFSM) Evaluate(m model.TrendMetrics, now time.Time) BurstTransition {
	f.mu.Lock()
	defer f.mu.Unlock()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	from := f.state
	qualified := m.Momentum >= f.highMark && m.SampleClusters >= f.minClusters && m.CoverageRatio >= f.minCoverage
	shouldAlert := false
	reason := ""

	switch f.state {
	case BurstNormal:
		if qualified {
			f.confirmCount = 1
			if f.confirmWindows <= 1 {
				f.state = BurstAlerting
				reason = "momentum burst confirmed"
			} else {
				f.state = BurstCandidate
				reason = "momentum above highMark, awaiting confirmation"
			}
		} else {
			f.confirmCount = 0
		}
	case BurstCandidate:
		if qualified {
			f.confirmCount++
			if f.confirmCount >= f.confirmWindows {
				f.state = BurstAlerting
				reason = "consecutive burst windows confirmed"
			}
		} else if m.Momentum <= f.lowMark || m.CoverageRatio < f.minCoverage {
			f.state = BurstNormal
			f.confirmCount = 0
			reason = "dropped below lowMark or coverage guard"
		}
	case BurstAlerting:
		if m.Momentum <= f.lowMark {
			f.state = BurstNormal
			f.confirmCount = 0
			reason = "momentum cooled below lowMark"
		}
	}

	if f.state == BurstAlerting && from != BurstAlerting {
		if f.lastAlertAt.IsZero() || now.Sub(f.lastAlertAt) >= f.alertCooldown {
			shouldAlert = true
			f.lastAlertAt = now
		}
	}

	return BurstTransition{
		From:        from,
		To:          f.state,
		Changed:     from != f.state,
		ShouldAlert: shouldAlert,
		Reason:      reason,
	}
}

func clamp(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
