package model

import (
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTruncateRunes(t *testing.T) {
	s := "你好世界hello"
	got := TruncateRunes(s, 4)
	if got != "你好世界" {
		t.Fatalf("got %q, want %q", got, "你好世界")
	}
	if utf8.RuneCountInString(TruncateRunes(strings.Repeat("a", 5000), MaxPromptRunes)) != MaxPromptRunes {
		t.Fatal("expected exact truncation to MaxPromptRunes")
	}
}

func TestTokenUsageNormalizeAndAdd(t *testing.T) {
	u := TokenUsage{
		InputTokens:         100,
		OutputTokens:        50,
		CacheReadTokens:     25,
		CacheCreationTokens: 10,
		ReasoningTokens:     5,
	}
	u.Normalize()
	if u.TotalTokens != 190 {
		t.Fatalf("got TotalTokens=%d, want 190", u.TotalTokens)
	}

	var sum TokenUsage
	sum.Add(u)
	sum.Add(TokenUsage{InputTokens: 10, OutputTokens: 5, TotalTokens: 15})
	if sum.InputTokens != 110 || sum.TotalTokens != 205 {
		t.Fatalf("unexpected sum: %+v", sum)
	}
}

func TestBuildWorkSummary(t *testing.T) {
	long := strings.Repeat("x", 300)
	got := BuildWorkSummary(EventTurnComplete, "prompt", "# "+long, nil)
	if utf8.RuneCountInString(got) != MaxWorkSummaryRunes {
		t.Fatalf("got %d runes, want %d", utf8.RuneCountInString(got), MaxWorkSummaryRunes)
	}
	if strings.HasPrefix(got, "#") {
		t.Fatalf("expected markdown heading prefix stripped, got %q", got)
	}

	gotHeading := BuildWorkSummary(EventTurnComplete, "prompt", "# Short Heading\nBody", nil)
	if gotHeading != "Short Heading" {
		t.Fatalf("got %q, want %q", gotHeading, "Short Heading")
	}
}
