package service

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/daily-english/internal/model"
	"linuxwebtool.local/daily-english/internal/store"
)

func TestRatioCorrectionAndWarn(t *testing.T) {
	// 100 tokens with 12 unknown at A2 (ceiling 0.08): first output triggers a
	// correction round; second is clean.
	bad := validModelJSONWithCount(88, 12)
	good := validModelJSONWithCount(96, 4)
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return bad, nil },
		func(context.Context) (string, error) { return good, nil },
	}}
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)
	day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24", Level: "A2"})
	if err != nil {
		t.Fatal(err)
	}
	if day.Status != model.StatusReady || day.GeneratedBy.Source != model.SourceLLM || fake.callCount() != 2 {
		t.Fatalf("expected correction retry: status=%s source=%s calls=%d", day.Status, day.GeneratedBy.Source, fake.callCount())
	}
	if day.Lex.NewTokens != 4 || day.Lex.Tokens != 100 {
		t.Fatalf("lex = %+v", day.Lex)
	}
	// Correction prompt mentioned the ratio problem.
	if len(fake.lastMsgs) < 2 || !strings.Contains(fake.lastMsgs[1].Content, "ratio") {
		t.Fatalf("correction feedback missing")
	}

	// If still exceeding after correction, keep content with quality warning.
	fake2 := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return bad, nil },
	}}
	svc2, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake2)))
	configureModel(t, svc2, fake2)
	day2, err := svc2.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24", Level: "A2"})
	if err != nil {
		t.Fatal(err)
	}
	if day2.Status != model.StatusReady || day2.GeneratedBy.Source != model.SourceLLM {
		t.Fatalf("over-ceiling content should be kept: %+v", day2.GeneratedBy)
	}
	found := false
	for _, w := range day2.Quality.Warnings {
		if w == "new_ratio_exceeds" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing new_ratio_exceeds warning: %v", day2.Quality.Warnings)
	}
}

func TestTemplateFallbackOnModelFailures(t *testing.T) {
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	cases := []struct {
		name string
		fn   func(context.Context) (string, error)
	}{
		{"non-json", func(context.Context) (string, error) { return "sorry, I cannot do that", nil }},
		{"schema-bad", func(context.Context) (string, error) { return `{"title":"x"}`, nil }},
		{"transport-error", func(context.Context) (string, error) { return "", context.DeadlineExceeded }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeModel{outputs: []func(context.Context) (string, error){tc.fn}}
			svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
			configureModel(t, svc, fake)
			day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24", Level: "B1"})
			if err != nil {
				t.Fatal(err)
			}
			if day.Status != model.StatusReady || day.GeneratedBy.Source != model.SourceTemplate {
				t.Fatalf("expected template fallback: status=%s source=%s", day.Status, day.GeneratedBy.Source)
			}
			if len(day.Questions) < 6 || len(day.Passage) == 0 {
				t.Fatalf("template content incomplete")
			}
			// Template is graded server-side and usable.
			att, err := svc.CreateAttempt("2026-12-24", false, false, false, 1)
			if err != nil || len(att.Questions) == 0 {
				t.Fatalf("template attempt failed: %v", err)
			}
			res, err := svc.Submit("2026-12-24", SubmitRequest{AttemptID: att.AttemptID, Answers: map[string]any{"q1": "A"}})
			if err != nil || res.Result == nil || res.Result.MaxScore < 6 {
				t.Fatalf("template grading failed: %v %+v", err, res)
			}
			if day.GeneratedBy.FallbackReason == "" {
				t.Fatalf("fallback reason missing")
			}
		})
	}

	// Missing credentials: explicit failure, no template, no retries.
	fake := &fakeModel{}
	svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	day, err := svc.GenerateSync(context.Background(), GenerateOptions{Date: "2026-12-24"})
	if err != nil {
		t.Fatal(err)
	}
	if day.Status != model.StatusFailed || !strings.Contains(day.Error, "no_credentials") {
		t.Fatalf("expected no_credentials failure, got %s %q", day.Status, day.Error)
	}
	if fake.callCount() != 0 {
		t.Fatalf("model called without credentials")
	}
}

func TestSchedulerTimezoneIdempotencyCatchUpAndNoDoubleTrigger(t *testing.T) {
	fake := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	// 2026-12-24 00:10 UTC == 08:10 Asia/Shanghai; planned 07:30 local has passed.
	now := time.Date(2026, 12, 24, 0, 10, 0, 0, time.UTC)
	svc, _, _ := newTestService(t, fixedClock(now), WithLLMFactory(factoryFor(fake)))
	configureModel(t, svc, fake)
	enabled := true
	tz := "Asia/Shanghai"
	tm := "07:30"
	catch := true
	if _, err := svc.UpdateSettings(SettingsPayload{Plan: &PlanPayload{Enabled: &enabled, Timezone: &tz, Time: &tm, CatchUp: &catch}}); err != nil {
		t.Fatal(err)
	}
	schedStart := now
	svc.schedMu.Lock()
	svc.schedStart = schedStart
	svc.schedMu.Unlock()

	// Before the slot (07:30 local = 23:30 UTC previous day) nothing triggers.
	if got := svc.TickScheduler(time.Date(2026, 12, 23, 23, 29, 0, 0, time.UTC)); got != "" {
		t.Fatalf("should not trigger before slot: %s", got)
	}
	// After slot: catch-up triggers once for the local date 2026-12-24.
	got := svc.TickScheduler(now)
	if got != "2026-12-24" {
		t.Fatalf("expected catch-up trigger, got %q", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	day, err := svc.WaitForDay(ctx, "2026-12-24")
	if err != nil || day.Status != model.StatusReady {
		t.Fatalf("scheduled generation failed: %v %+v", err, day)
	}
	// Repeated ticks and restart catch-up are idempotent: single upstream call.
	svc.TickScheduler(now.Add(time.Minute))
	svc.TickScheduler(now.Add(2 * time.Minute))
	if fake.callCount() != 1 {
		t.Fatalf("scheduler triggered repeated model calls: %d", fake.callCount())
	}
	// Next run is tomorrow 07:30 local = 2026-12-24T23:30Z.
	next := svc.nextRunAfter(now, schedStart)
	wantNext := time.Date(2026, 12, 25, 7, 30, 0, 0, mustLoc("Asia/Shanghai"))
	if !next.Equal(wantNext) {
		t.Fatalf("next run = %s, want %s", next, wantNext)
	}
	// Different timezone boundary: 23:40 UTC is already next day in Shanghai.
	if d := DateIn(time.Date(2026, 12, 24, 23, 40, 0, 0, time.UTC), "Asia/Shanghai"); d != "2026-12-25" {
		t.Fatalf("tz date = %s", d)
	}
	if d := DateIn(time.Date(2026, 12, 24, 23, 40, 0, 0, time.UTC), "UTC"); d != "2026-12-24" {
		t.Fatalf("utc date = %s", d)
	}

	// catchUp=false: missed slot at startup does not trigger.
	now2 := time.Date(2026, 12, 26, 1, 0, 0, 0, time.UTC) // 09:00 Shanghai, slot missed since 07:30
	fake2 := &fakeModel{outputs: []func(context.Context) (string, error){
		func(context.Context) (string, error) { return validModelJSON("A2", ""), nil },
	}}
	svc2, _, _ := newTestService(t, fixedClock(now2), WithLLMFactory(factoryFor(fake2)))
	configureModel(t, svc2, fake2)
	catchOff := false
	_, _ = svc2.UpdateSettings(SettingsPayload{Plan: &PlanPayload{Enabled: &enabled, Timezone: &tz, Time: &tm, CatchUp: &catchOff}})
	svc2.schedMu.Lock()
	svc2.schedStart = now2
	svc2.schedMu.Unlock()
	if got := svc2.TickScheduler(now2); got != "" {
		t.Fatalf("catchUp=false should not catch up missed slot: %s", got)
	}
	// A slot after start triggers normally.
	if got := svc2.TickScheduler(time.Date(2026, 12, 26, 23, 30, 0, 0, time.UTC)); got != "2026-12-27" {
		t.Fatalf("normal post-start slot should trigger, got %q", got)
	}
	ctx2, cancel2 := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel2()
	if d, err := svc2.WaitForDay(ctx2, "2026-12-27"); err != nil || d.Status != model.StatusReady {
		t.Fatalf("post-start slot generation failed: %v", err)
	}
}

func osRead(path string) (string, error) {
	b, err := os.ReadFile(path)
	return string(b), err
}

func osStat(path string) (os.FileInfo, error) { return os.Stat(path) }

func writeFile(path, content string) error { return os.WriteFile(path, []byte(content), 0o600) }

func jsonMarshal(v any) (string, error) {
	b, err := json.Marshal(v)
	return string(b), err
}

func mustLoc(name string) *time.Location {
	loc, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return loc
}

func TestSettingsValidationCredentialAndUnbinding(t *testing.T) {
	svc, _, dir := newTestService(t)
	bad := "http://api.example.com/v1"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{BaseURL: &bad}}); err == nil {
		t.Fatal("http base_url must be rejected")
	}
	q := "https://api.example.com/v1?x=1"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{BaseURL: &q}}); err == nil {
		t.Fatal("base_url with query must be rejected")
	}
	badTZ := "Mars/Olympus"
	if _, err := svc.UpdateSettings(SettingsPayload{Plan: &PlanPayload{Timezone: &badTZ}}); err == nil {
		t.Fatal("invalid timezone must be rejected")
	}
	badTime := "25:99"
	if _, err := svc.UpdateSettings(SettingsPayload{Plan: &PlanPayload{Time: &badTime}}); err == nil {
		t.Fatal("invalid time must be rejected")
	}
	neg := -0.1
	if _, err := svc.UpdateSettings(SettingsPayload{Lex: &LexPayload{NewRatioMaxA2: &neg}}); err == nil {
		t.Fatal("negative ratio ceiling must be rejected")
	}

	good := "https://api.example.com/v1"
	chat := "gpt-test"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{BaseURL: &good, ChatModel: &chat}}); err != nil {
		t.Fatal(err)
	}
	cred, err := svc.SetCredential("sk-test-secret-key-1234567890")
	if err != nil || !cred.HasKey || cred.MaskedTail != "7890" {
		t.Fatalf("credential meta = %+v err=%v", cred, err)
	}
	raw, _ := osRead(dir + "/secrets.json")
	if !strings.Contains(raw, "sk-test-secret-key-1234567890") {
		t.Fatal("secret not persisted to state dir")
	}
	// Settings view never contains the key.
	viewJSON, _ := jsonMarshal(svc.SettingsView())
	if strings.Contains(viewJSON, "sk-test-secret-key") {
		t.Fatal("settings view leaked key")
	}
	// Probe log lines never include the key.
	for _, line := range svc.LogTail(100) {
		if strings.Contains(line, "sk-test-secret") {
			t.Fatal("log leaked key")
		}
	}
	// Changing base URL unbinds the credential.
	newBase := "https://api2.example.com/v1"
	if _, err := svc.UpdateSettings(SettingsPayload{Endpoint: &EndpointPayload{BaseURL: &newBase}}); err != nil {
		t.Fatal(err)
	}
	has, tail, _ := svc.SecretMeta()
	if has || tail != "" {
		t.Fatalf("credential should be unbound after base_url change: has=%v tail=%q", has, tail)
	}
	// Clear via empty string.
	if _, err := svc.SetCredential(""); err != nil {
		t.Fatal(err)
	}
	has, _, _ = svc.SecretMeta()
	if has {
		t.Fatal("credential should be cleared")
	}
	// Key stored with 0600 permissions.
	if _, err := svc.SetCredential("sk-another-test-key-1234"); err != nil {
		t.Fatal(err)
	}
	info, err := osStat(dir + "/secrets.json")
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("secrets.json perm = %v err=%v", info.Mode().Perm(), err)
	}
}

func TestCorruptDayDoesNotBlockOthers(t *testing.T) {
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	svc, st, _ := newTestService(t, fixedClock(now))
	if err := st.SaveDay(&model.DayArtifact{ArtifactV: 1, ID: "d_20261223", Date: "2026-12-23", Level: "A2", Status: model.StatusReady, Title: "ok", CreatedAt: now, UpdatedAt: now}); err != nil {
		t.Fatal(err)
	}
	// Corrupt one file directly.
	if err := writeFile(st.Dir()+"/days/2026-12-22.json", "{not json"); err != nil {
		t.Fatal(err)
	}
	days, err := svc.ListDays("", "", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(days) != 1 || days[0].Date != "2026-12-23" {
		t.Fatalf("days = %+v", days)
	}
	if _, err := osStat(st.Dir() + "/days/2026-12-22.json.corrupt"); err != nil {
		t.Fatalf("corrupt file not quarantined: %v", err)
	}
	_ = store.ValidDate("2026-12-22")
}
