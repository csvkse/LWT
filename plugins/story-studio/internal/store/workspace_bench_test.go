package store

import (
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"linuxwebtool.local/story-studio/internal/model"
)

func BenchmarkChapterCommit(b *testing.B) {
	for _, count := range []int{10, 100, 1000} {
		b.Run(fmt.Sprint(count), func(b *testing.B) {
			s, err := New(b.TempDir())
			if err != nil {
				b.Fatal(err)
			}
			p, err := s.SaveNovel(model.NovelProject{Title: "测试"})
			if err != nil {
				b.Fatal(err)
			}
			chapters := make([]model.NovelChapter, count)
			for i := range chapters {
				chapters[i] = model.NovelChapter{ProjectID: p.ID, ChapterNo: i + 1, ContentMD: strings.Repeat("字", 3000)}
			}
			p, chapters, err = s.Commit(p, chapters, nil)
			if err != nil {
				b.Fatal(err)
			}
			times := make([]time.Duration, b.N)
			b.ResetTimer()
			for i := range times {
				chapters[0].ContentMD = fmt.Sprint(i) + strings.Repeat("字", 3000)
				start := time.Now()
				p, chapters, err = s.Commit(p, chapters[:1], nil)
				times[i] = time.Since(start)
				if err != nil {
					b.Fatal(err)
				}
			}
			b.StopTimer()
			sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
			b.ReportMetric(float64(times[(len(times)-1)/2].Microseconds())/1000, "p50-ms")
			b.ReportMetric(float64(times[(len(times)*95-1)/100].Microseconds())/1000, "p95-ms")
		})
	}
}
