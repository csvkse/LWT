package parser

import "testing"

func TestDiagnosticsParseLine(t *testing.T) {
	d := &Diagnostics{}
	d.ParseLine("#7 [3/12] RUN dotnet publish")
	if d.StepCurrent != 3 || d.StepTotal != 12 {
		t.Fatalf("expected 3/12, got %d/%d", d.StepCurrent, d.StepTotal)
	}
	d.ParseLine("Program.cs(1,1): warning CS0168: unused")
	d.ParseLine("Program.cs(2,1): error CS0103: missing")
	if d.WarningCount != 1 || d.ErrorCount != 1 {
		t.Fatalf("unexpected counts: warn=%d err=%d", d.WarningCount, d.ErrorCount)
	}
}
